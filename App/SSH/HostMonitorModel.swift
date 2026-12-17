import AppKit
import SoleilCore
import Observation

/// Samples the hosts the user put on the monitor page over their shared login.
/// Every 3 s while the page is on screen, every 15 s otherwise (offline alerts, device cards).
@Observable @MainActor
final class HostMonitorModel {
    struct Point: Identifiable, Equatable {
        let time: Date
        let cpu: Double?
        let memory: Double?
        let gpu: Double?
        let received: Double?
        let sent: Double?
        var id: Date { time }
    }

    enum Shell { case posix, windows }

    struct HostState {
        var snapshot: HostSnapshot?
        var cpu: Double?
        var receiveRate: Double?
        var sendRate: Double?
        var history: [Point] = []
        var updated: Date?
        var problem: String?
        var needsLogin = false
        var failures = 0
        var offline = false
        var shell: Shell?
        var sampling = false
    }

    struct Settings: Codable, Equatable {
        var hosts: [String] = []
        var compact = false
        var alertOffline = true
    }

    static let historyLength = 120
    /// Interface names left out of the network rate (virtual, loopback-like, container bridges).
    static let virtualInterfacePrefixes = ["lo", "veth", "docker", "br-", "virbr", "cni", "flannel", "awdl", "llw",
                                           "anpi", "bridge", "feth", "utun", "gif", "stf", "ap", "vEthernet"]

    private(set) var settings: Settings
    private(set) var states: [String: HostState] = [:]
    /// The page is on screen: sample faster.
    var pageVisible = false {
        didSet { if pageVisible && !oldValue { for alias in settings.hosts { wake(alias) } } }
    }

    let tool: SSHToolModel
    private let store = SSHToolStore<Settings>(name: "ssh-monitor.json")
    private var loops: [String: Task<Void, Never>] = [:]
    private var sleepers: [String: CheckedContinuation<Void, Never>] = [:]

    init(tool: SSHToolModel) {
        self.tool = tool
        settings = store.load() ?? Settings()
    }

    func start() {
        for alias in settings.hosts { startLoop(alias) }
    }

    func stopAll() {
        for alias in Array(loops.keys) { stopLoop(alias) }
    }

    func isMonitored(_ alias: String) -> Bool { settings.hosts.contains(alias) }

    func add(_ alias: String) {
        guard !isMonitored(alias) else { return }
        settings.hosts.append(alias)
        persist()
        startLoop(alias)
    }

    func remove(_ alias: String) {
        settings.hosts.removeAll { $0 == alias }
        persist()
        stopLoop(alias)
        states[alias] = nil
    }

    func move(from source: IndexSet, to destination: Int) {
        settings.hosts.move(fromOffsets: source, toOffset: destination)
        persist()
    }

    var compact: Bool {
        get { settings.compact }
        set { settings.compact = newValue; persist() }
    }

    var alertOffline: Bool {
        get { settings.alertOffline }
        set { settings.alertOffline = newValue; persist() }
    }

    private func persist() { try? store.save(settings) }

    /// Logs in (asking for a password if needed) and samples at once.
    func login(_ alias: String) {
        Task {
            _ = try? await tool.connection(alias).controlSocket(interactive: true)
            wake(alias)
        }
    }

    // MARK: Sampling

    private func startLoop(_ alias: String) {
        guard loops[alias] == nil else { return }
        tool.connection(alias).retain()
        loops[alias] = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.sample(alias)
                await self.pause(alias, seconds: self.pageVisible ? 3 : 15)
            }
        }
    }

    private func stopLoop(_ alias: String) {
        loops.removeValue(forKey: alias)?.cancel()
        sleepers.removeValue(forKey: alias)?.resume()
        tool.existingConnection(alias)?.release()
    }

    private func pause(_ alias: String, seconds: Int) async {
        await withCheckedContinuation { continuation in
            sleepers[alias] = continuation
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(seconds))
                self?.sleepers.removeValue(forKey: alias)?.resume()
            }
        }
    }

    /// Samples now instead of at the next tick.
    func wake(_ alias: String) {
        sleepers.removeValue(forKey: alias)?.resume()
    }

    private func sample(_ alias: String) async {
        var state = states[alias] ?? HostState()
        guard tool.record(alias) != nil else {
            state.problem = "~/.ssh/config 里没有 \(alias)"
            states[alias] = state
            return
        }
        state.sampling = true
        states[alias] = state
        let connection = tool.connection(alias)
        let result = await Self.read(connection, shell: state.shell)
        state = states[alias] ?? state
        state.sampling = false
        switch result {
        case .success(let (snapshot, shell)):
            let now = Date()
            state.shell = shell
            state.cpu = snapshot.cpuUsage(since: state.snapshot)
            if let previous = state.snapshot, let at = state.updated {
                let seconds = now.timeIntervalSince(at)
                let rx = Self.physical(snapshot).received - Self.physical(previous).received
                let tx = Self.physical(snapshot).sent - Self.physical(previous).sent
                state.receiveRate = seconds > 0 && rx >= 0 ? Double(rx) / seconds : nil
                state.sendRate = seconds > 0 && tx >= 0 ? Double(tx) / seconds : nil
            }
            state.snapshot = snapshot
            state.updated = now
            state.problem = nil
            state.needsLogin = false
            if state.offline, settings.alertOffline {
                AppNotifications.shared.post(.hostOffline, title: "\(alias) 恢复在线", body: "监控又能读到这台主机了。")
            }
            state.failures = 0
            state.offline = false
            let memory = snapshot.memoryTotal.flatMap { total in snapshot.memoryUsed.map { total > 0 ? Double($0) / Double(total) * 100 : 0 } }
            let gpus = snapshot.gpus.compactMap(\.utilization)
            state.history.append(Point(time: now, cpu: state.cpu, memory: memory,
                                       gpu: gpus.isEmpty ? nil : gpus.reduce(0, +) / Double(gpus.count),
                                       received: state.receiveRate, sent: state.sendRate))
            if state.history.count > Self.historyLength { state.history.removeFirst(state.history.count - Self.historyLength) }
        case .failure(let problem):
            state.failures += 1
            state.problem = problem.message
            state.needsLogin = problem.needsLogin
            if state.failures >= 3, !state.offline, !problem.needsLogin {
                state.offline = true
                if settings.alertOffline {
                    AppNotifications.shared.post(.hostOffline, title: "\(alias) 离线", body: problem.message)
                }
            }
        }
        states[alias] = state
    }

    struct Problem: Error {
        var message: String
        var needsLogin = false
    }

    private static func read(_ connection: SSHHostConnection, shell: Shell?) async -> Result<(HostSnapshot, Shell), Problem> {
        do {
            if shell != .windows {
                let output = try await connection.run(HostMonitorScript.posixRunner, input: Data(HostMonitorScript.posix.utf8),
                                                      timeout: .seconds(20), outputLimit: 1 << 20, interactive: false)
                if let snapshot = HostMonitorScript.parse(String(decoding: output.stdout, as: UTF8.self)) {
                    return .success((snapshot, .posix))
                }
                if shell == .posix { return .failure(Problem(message: "读不懂主机的回应")) }
            }
            let output = try await connection.run(HostMonitorScript.windows, timeout: .seconds(30), outputLimit: 1 << 20,
                                                  interactive: false)
            if let snapshot = HostMonitorScript.parse(String(decoding: output.stdout, as: UTF8.self)) {
                return .success((snapshot, .windows))
            }
            return .failure(Problem(message: "这台主机的系统暂不支持监控"))
        } catch let error as SSHHostConnection.LoginError {
            return .failure(Problem(message: error.localizedDescription, needsLogin: error.title == "需要密码"))
        } catch let error as RemoteCommandError {
            return .failure(Problem(message: error.message))
        } catch {
            return .failure(Problem(message: error.localizedDescription))
        }
    }

    static func physical(_ snapshot: HostSnapshot) -> (received: Int64, sent: Int64) {
        let interfaces = snapshot.interfaces.filter { interface in
            !virtualInterfacePrefixes.contains { interface.name.hasPrefix($0) }
        }
        return (interfaces.reduce(0) { $0 + $1.received }, interfaces.reduce(0) { $0 + $1.sent })
    }

    // MARK: For other views

    /// "CPU 12% · GPU 35% · 显存 1.5/24 GB", for device cards.
    func summary(_ alias: String) -> String? {
        guard let state = states[alias], let snapshot = state.snapshot, !state.offline else { return nil }
        var parts: [String] = []
        if let cpu = state.cpu { parts.append("CPU \(Int(cpu.rounded()))%") }
        let utilizations = snapshot.gpus.compactMap(\.utilization)
        if !utilizations.isEmpty { parts.append("GPU \(Int((utilizations.reduce(0, +) / Double(utilizations.count)).rounded()))%") }
        let used = snapshot.gpus.compactMap(\.memoryUsed).reduce(0, +)
        let total = snapshot.gpus.compactMap(\.memoryTotal).reduce(0, +)
        if total > 0 { parts.append(String(format: "显存 %.1f/%.0f GB", used / 1024, total / 1024)) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// The last disk usage of `folder` (du one level down).
    func diskUsage(_ alias: String, folder: String) async -> Result<(folder: String, entries: [DiskUsageScript.Entry], total: Int64?), Problem> {
        do {
            let output = try await tool.connection(alias).run(DiskUsageScript.script, input: Data((folder + "\n").utf8),
                                                             timeout: .seconds(75), outputLimit: 1 << 20)
            let text = String(decoding: output.stdout, as: UTF8.self)
            guard let parsed = DiskUsageScript.parse(text) else {
                return .failure(Problem(message: output.status == 3 ? "打不开 \(folder)" : "读不到磁盘占用"))
            }
            return .success((parsed.folder, parsed.entries, DiskUsageScript.total(text)))
        } catch let error as RemoteCommandError {
            return .failure(Problem(message: error.message))
        } catch {
            return .failure(Problem(message: error.localizedDescription))
        }
    }
}
