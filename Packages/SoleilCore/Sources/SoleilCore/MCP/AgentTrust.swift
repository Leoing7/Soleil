import Darwin
import Foundation

/// Who is behind an MCP connection, as far as this Mac can tell: the program that started
/// `soleil-mcp` (skipping shells and `env`) plus the name the client reports. Any program of
/// the same user could imitate both, so remembering an Agent only saves the confirmation; the
/// sharing switches still decide what it can reach.
public struct AgentIdentity: Codable, Hashable, Sendable {
    public var name: String
    public var executable: String

    public init(name: String, executable: String) {
        self.name = name
        self.executable = executable
    }

    static let launchers: Set<String> = ["sh", "bash", "zsh", "dash", "fish", "env", "login", "sudo", "nohup"]

    /// The identity of the agent that started the bridge process `bridgePID`.
    public static func of(bridgePID: Int32, clientName: String?) -> AgentIdentity? {
        var pid = parent(of: bridgePID)
        var path: String?
        for _ in 0..<4 {
            guard let current = pid, current > 1, let executable = executablePath(current) else { break }
            path = executable
            guard launchers.contains((executable as NSString).lastPathComponent) else { break }
            pid = parent(of: current)
        }
        guard let path else { return nil }
        return AgentIdentity(name: clientName ?? "", executable: path)
    }

    static func parent(of pid: Int32) -> Int32? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return Int32(info.pbi_ppid)
    }

    static func executablePath(_ pid: Int32) -> String? {
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
        guard length > 0 else { return nil }
        return String(decoding: buffer.prefix(Int(length)).map { UInt8(bitPattern: $0) }, as: UTF8.self)
    }
}

/// Agents the user chose to remember in an approval panel: their operations need no further
/// confirmation (sharing still applies). `~/Library/Application Support/Soleil/MCP/remembered-agents.json`.
public struct RememberedAgents: Codable, Equatable, Sendable {
    public struct Entry: Codable, Hashable, Identifiable, Sendable {
        public var identity: AgentIdentity
        public var rememberedAt: Date
        public var id: AgentIdentity { identity }

        public init(identity: AgentIdentity, rememberedAt: Date = Date()) {
            self.identity = identity
            self.rememberedAt = rememberedAt
        }
    }

    public var entries: [Entry]

    public init(entries: [Entry] = []) { self.entries = entries }

    public func contains(_ identity: AgentIdentity?) -> Bool {
        guard let identity else { return false }
        return entries.contains { $0.identity == identity }
    }

    public mutating func remember(_ identity: AgentIdentity, now: Date = Date()) {
        guard !contains(identity) else { return }
        entries.append(Entry(identity: identity, rememberedAt: now))
    }

    public mutating func forget(_ identity: AgentIdentity) {
        entries.removeAll { $0.identity == identity }
    }

    public static let store = SSHToolStore<RememberedAgents>(name: "MCP/remembered-agents.json")
}
