import Darwin
import Foundation

/// One thing the user (or an Agent) did with a host: kept in 操作记录 and exportable.
/// Records hold names, paths and command lines only, never passwords or file contents.
public struct ActivityRecord: Codable, Hashable, Identifiable, Sendable {
    public enum Area: String, Codable, CaseIterable, Sendable {
        case hosts, terminal, files, tunnels, containers, jobs, agent

        public var title: String {
            switch self {
            case .hosts: return "主机"
            case .terminal: return "终端"
            case .files: return "文件"
            case .tunnels: return "隧道"
            case .containers: return "容器"
            case .jobs: return "后台任务"
            case .agent: return "Agent"
            }
        }
    }

    public var id: UUID
    public var time: Date
    public var area: Area
    /// The SSH host alias or device name.
    public var host: String
    public var action: String
    public var detail: String
    public var ok: Bool
    /// Who did it when it was not the user (an Agent client's name).
    public var actor: String?

    public init(id: UUID = UUID(), time: Date = Date(), area: Area, host: String, action: String,
                detail: String = "", ok: Bool = true, actor: String? = nil) {
        self.id = id
        self.time = time
        self.area = area
        self.host = host
        self.action = action
        self.detail = ActivityRecord.clip(detail)
        self.ok = ok
        self.actor = actor
    }

    /// One line, at most 300 characters.
    static func clip(_ text: String) -> String {
        let line = text.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ⏎ ")
        return line.count > 300 ? String(line.prefix(299)) + "…" : line
    }
}

/// `~/Library/Application Support/Soleil/activity.jsonl` (0600): one JSON record per line.
/// Records older than 180 days, and beyond the newest 20 000, are dropped when it grows.
public final class ActivityLog: @unchecked Sendable {
    public static let retentionDays = 180
    public static let maximumRecords = 20_000

    public let url: URL
    private let lock = NSLock()
    private var appendsSincePrune = 0

    public init(base: URL? = nil) {
        let root = base ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Soleil", isDirectory: true)
        url = root.appendingPathComponent("activity.jsonl")
    }

    private static func encoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }

    private static func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }

    public func append(_ record: ActivityRecord) {
        guard var line = try? Self.encoder().encode(record) else { return }
        line.append(0x0A)
        lock.withLock {
            let manager = FileManager.default
            try? manager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                         attributes: [.posixPermissions: 0o700])
            let fd = open(url.path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0o600)
            guard fd >= 0 else { return }
            line.withUnsafeBytes { _ = write(fd, $0.baseAddress, $0.count) }
            close(fd)
            appendsSincePrune += 1
            if appendsSincePrune >= 200 {
                appendsSincePrune = 0
                pruneLocked(now: Date())
            }
        }
    }

    /// Every kept record, oldest first.
    public func load() -> [ActivityRecord] {
        lock.withLock { loadLocked() }
    }

    private func loadLocked() -> [ActivityRecord] {
        guard let data = try? Data(contentsOf: url) else { return [] }
        let decoder = Self.decoder()
        return data.split(separator: 0x0A).compactMap { try? decoder.decode(ActivityRecord.self, from: Data($0)) }
    }

    public func clear() {
        lock.withLock { _ = unlink(url.path) }
    }

    public func prune(now: Date = Date()) {
        lock.withLock { pruneLocked(now: now) }
    }

    private func pruneLocked(now: Date) {
        let cutoff = now.addingTimeInterval(-Double(Self.retentionDays) * 86_400)
        let all = loadLocked()
        let kept = Array(all.filter { $0.time >= cutoff }.suffix(Self.maximumRecords))
        guard kept.count != all.count else { return }
        let encoder = Self.encoder()
        var data = Data()
        for record in kept {
            guard let line = try? encoder.encode(record) else { continue }
            data.append(line)
            data.append(0x0A)
        }
        let temporary = url.deletingLastPathComponent().appendingPathComponent(".activity.\(UUID().uuidString).tmp")
        guard FileManager.default.createFile(atPath: temporary.path, contents: data,
                                             attributes: [.posixPermissions: 0o600]) else { return }
        if rename(temporary.path, url.path) != 0 { unlink(temporary.path) }
    }

    // MARK: Export

    public static func csv(_ records: [ActivityRecord]) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = .current
        func field(_ text: String) -> String {
            var value = text
            // A leading = + - @ would run as a formula in a spreadsheet.
            if let first = value.first, "=+-@\t\r".contains(first) { value = "'" + value }
            if value.contains(where: { $0 == "," || $0 == "\"" || $0 == "\n" || $0 == "\r" }) {
                return "\"" + value.replacingOccurrences(of: "\"", with: "\"\"") + "\""
            }
            return value
        }
        var lines = ["时间,类别,主机,操作,详情,结果,执行者"]
        for record in records {
            lines.append([formatter.string(from: record.time), record.area.title, record.host, record.action,
                          record.detail, record.ok ? "成功" : "失败", record.actor ?? "用户"].map(field)
                .joined(separator: ","))
        }
        return lines.joined(separator: "\r\n") + "\r\n"
    }

    public static func json(_ records: [ActivityRecord]) throws -> Data {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try encoder.encode(records)
    }
}
