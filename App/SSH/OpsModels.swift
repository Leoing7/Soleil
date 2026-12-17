import AppKit
import SoleilCore
import UniformTypeIdentifiers

/// 操作记录: what the user and Agents did with hosts, files, tunnels, containers and jobs.
@Observable @MainActor
final class ActivityRecorder {
    static let shared = ActivityRecorder()

    private(set) var records: [ActivityRecord] = []
    @ObservationIgnored private let log = ActivityLog()
    @ObservationIgnored private var loaded = false

    func load() {
        guard !loaded else { return }
        loaded = true
        let log = self.log
        Task {
            let all = await Task.detached { log.prune(); return log.load() }.value
            // Records made while loading are newer than the file's; they may be in it already.
            let saved = Set(all.map(\.id))
            records = records.filter { !saved.contains($0.id) } + all.reversed()
        }
    }

    func record(_ area: ActivityRecord.Area, host: String, _ action: String, detail: String = "",
                ok: Bool = true, actor: String? = nil) {
        let record = ActivityRecord(area: area, host: host, action: action, detail: detail, ok: ok, actor: actor)
        records.insert(record, at: 0)
        if records.count > ActivityLog.maximumRecords { records.removeLast(records.count - ActivityLog.maximumRecords) }
        let log = self.log
        Task.detached { log.append(record) }
    }

    func clear() {
        records = []
        let log = self.log
        Task.detached { log.clear() }
    }

    /// Asks where to save, then writes the records (oldest first) as CSV or JSON.
    func export(_ records: [ActivityRecord]) {
        let panel = NSSavePanel()
        let stamp = Date().formatted(.iso8601.year().month().day())
        panel.nameFieldStringValue = "Soleil 操作记录 \(stamp).csv"
        panel.allowedContentTypes = [.commaSeparatedText, .json]
        panel.allowsOtherFileTypes = false
        panel.isExtensionHidden = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let ordered = Array(records.reversed())
        do {
            if url.pathExtension.lowercased() == "json" {
                try ActivityLog.json(ordered).write(to: url, options: .atomic)
            } else {
                try Data(ActivityLog.csv(ordered).utf8).write(to: url, options: .atomic)
            }
        } catch {
            NSAlert(error: error).runModal()
        }
    }
}

/// 后台任务: nohup jobs per host.
@Observable @MainActor
final class BackgroundJobsModel {
    struct HostJobs {
        var jobs: [RemoteJob]?
        var loading = false
        var problem: String?
    }

    private(set) var hosts: [String: HostJobs] = [:]
    var alert: String?
    /// The app's model, for host pages.
    static weak var current: BackgroundJobsModel?
    let tool: SSHToolModel
    @ObservationIgnored private let activity = ActivityRecorder.shared

    init(tool: SSHToolModel) {
        self.tool = tool
    }

    enum JobError: LocalizedError {
        case failed(String)
        var errorDescription: String? { if case let .failed(text) = self { return text }; return nil }
    }

    /// Runs a job script on `alias`; Windows hosts have no `/bin/sh`.
    private func run(_ alias: String, _ script: String, timeout: Duration = .seconds(30),
                     interactive: Bool = true) async throws -> RemoteCommandOutput {
        try await tool.connection(alias).run(JobScript.runner, input: Data(script.utf8), timeout: timeout,
                                             outputLimit: 8 << 20, interactive: interactive)
    }

    func refresh(_ alias: String, interactive: Bool = true) {
        guard hosts[alias]?.loading != true else { return }
        hosts[alias, default: .init()].loading = true
        Task {
            do {
                let jobs = try await list(alias, interactive: interactive)
                hosts[alias, default: .init()].jobs = jobs
                hosts[alias, default: .init()].problem = nil
            } catch {
                hosts[alias, default: .init()].problem = error.localizedDescription
            }
            hosts[alias, default: .init()].loading = false
        }
    }

    func list(_ alias: String, interactive: Bool = true) async throws -> [RemoteJob] {
        let output = try await run(alias, JobScript.list, interactive: interactive)
        guard let jobs = JobScript.parseList(output.text) else {
            throw JobError.failed("读不懂任务列表（后台任务只支持 Linux 和 macOS 主机）")
        }
        return jobs
    }

    /// Starts `command`; returns the job ID.
    @discardableResult
    func start(_ alias: String, command: String, actor: String? = nil, interactive: Bool = true) async throws -> String {
        let id = JobScript.newID()
        guard let script = JobScript.start(id: id, command: command) else { throw JobError.failed("命令是空的或太长") }
        let output = try await run(alias, script, interactive: interactive)
        let ok = output.succeeded && output.text.contains("SOLEIL-JOB-STARTED")
        activity.record(.jobs, host: alias, "开始后台任务", detail: command, ok: ok, actor: actor)
        guard ok else {
            throw JobError.failed("没有启动：" + (output.stderr.last ?? "后台任务只支持 Linux 和 macOS 主机"))
        }
        return id
    }

    func stop(_ alias: String, id: String, actor: String? = nil, interactive: Bool = true) async throws {
        guard let script = JobScript.stop(id: id) else { return }
        let output = try await run(alias, script, interactive: interactive)
        let ok = output.succeeded
        activity.record(.jobs, host: alias, "停止后台任务", detail: title(alias, id), ok: ok, actor: actor)
        if !ok { throw JobError.failed(output.text.contains("MISSING") ? "这个任务已经不在了" : "没有停下来") }
    }

    func output(_ alias: String, id: String, lines: Int, interactive: Bool = true) async throws -> String {
        guard let script = JobScript.output(id: id, lines: lines) else { return "" }
        return try await run(alias, script, interactive: interactive).text
    }

    private func title(_ alias: String, _ id: String) -> String {
        hosts[alias]?.jobs?.first { $0.id == id }?.title ?? id
    }

    // MARK: UI actions

    func stopFromUI(_ alias: String, job: RemoteJob) {
        Task {
            do { try await stop(alias, id: job.id) } catch { alert = error.localizedDescription }
            refresh(alias)
        }
    }

    func remove(_ alias: String, job: RemoteJob) {
        guard let script = JobScript.remove(id: job.id) else { return }
        Task {
            do {
                let output = try await run(alias, script)
                activity.record(.jobs, host: alias, "删除后台任务", detail: job.title, ok: output.succeeded)
                if !output.succeeded { alert = "任务还在运行，先停止它" }
            } catch {
                alert = error.localizedDescription
            }
            refresh(alias)
        }
    }
}

/// Opens log windows (set by the main window, which has `openWindow`).
@MainActor
enum LogWindows {
    static var open: ((LogTarget) -> Void)?
}

/// What a log window follows.
struct LogTarget: Codable, Hashable {
    var alias: String
    var path: String
    var title: String?
}

/// `tail -F` of one remote file, kept to the last 5000 lines.
@Observable @MainActor
final class LogFollowModel {
    static let maximumLines = 5000

    private(set) var lines: [String] = []
    private(set) var state = "正在连接…"
    private(set) var running = false
    var paused = false
    @ObservationIgnored private var held: [String] = []
    @ObservationIgnored private var stream: RemoteLineStream?
    @ObservationIgnored private var task: Task<Void, Never>?
    /// Bumped by every start and stop, so a superseded tail never touches the window's state.
    @ObservationIgnored private var generation = 0
    let target: LogTarget
    let tool: SSHToolModel

    init(target: LogTarget, tool: SSHToolModel) {
        self.target = target
        self.tool = tool
    }

    func start() {
        guard task == nil else { return }
        guard let script = LogTailScript.follow(path: target.path) else {
            state = "路径要以 / 或 ~/ 开头"
            return
        }
        state = "正在连接…"
        generation += 1
        let current = generation
        task = Task {
            do {
                let socket = try await tool.connection(target.alias).controlSocket()
                // Closed or restarted while connecting: start no tail.
                guard current == generation, !Task.isCancelled else { return }
                let stream = try RemoteLineStream(script, overControlSocket: socket, host: target.alias)
                self.stream = stream
                running = true
                state = "正在跟踪"
                for await line in stream.lines {
                    guard current == generation else { break }
                    if paused {
                        held.append(line)
                        if held.count > Self.maximumLines { held.removeFirst(held.count - Self.maximumLines) }
                    } else {
                        append([line])
                    }
                }
                guard current == generation else { return }
                running = false
                state = "已结束"
            } catch {
                guard current == generation else { return }
                running = false
                state = error.localizedDescription
            }
            task = nil
        }
    }

    func stop() {
        generation += 1
        stream?.stop()
        stream = nil
        task?.cancel()
        task = nil
        running = false
    }

    func restart() {
        stop()
        lines = []
        held = []
        start()
    }

    func setPaused(_ value: Bool) {
        paused = value
        if !value, !held.isEmpty {
            append(held)
            held = []
        }
    }

    func clear() { lines = [] }

    private func append(_ new: [String]) {
        lines.append(contentsOf: new)
        if lines.count > Self.maximumLines { lines.removeFirst(lines.count - Self.maximumLines) }
    }
}
