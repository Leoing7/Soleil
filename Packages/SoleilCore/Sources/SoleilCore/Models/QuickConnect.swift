import Foundation

/// ⌘K "快速连接": fuzzy search over saved devices, or a new `user@host[:port]`.
public enum QuickConnect {
    public struct Address: Equatable, Sendable {
        public var username: String?
        public var host: String
        public var port: Int

        public var endpoint: String {
            "\(ConnectionProfile.bracketedHost(host)):\(port)"
        }
    }

    /// `host`, `host:port`, `user@host:port`, `[v6]:port`, or nil when it is not an address.
    public static func address(_ text: String) -> Address? {
        var rest = text.trimmingCharacters(in: .whitespaces)
        guard !rest.isEmpty, rest.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              !rest.contains("/") else { return nil }
        var username: String?
        if let at = rest.lastIndex(of: "@") {
            username = String(rest[..<at])
            rest = String(rest[rest.index(after: at)...])
            guard let name = username, !name.isEmpty, !name.contains(":") else { return nil }
        }
        var host = rest
        var port = ConnectionProfile.defaultPort
        if rest.hasPrefix("[") {
            guard let close = rest.firstIndex(of: "]") else { return nil }
            host = String(rest[rest.index(after: rest.startIndex)..<close])
            let tail = rest[rest.index(after: close)...]
            if !tail.isEmpty {
                guard tail.hasPrefix(":"), let value = Int(tail.dropFirst()) else { return nil }
                port = value
            }
        } else if rest.filter({ $0 == ":" }).count == 1, let colon = rest.firstIndex(of: ":") {
            host = String(rest[..<colon])
            guard let value = Int(rest[rest.index(after: colon)...]) else { return nil }
            port = value
        }
        guard !host.isEmpty, (1...65535).contains(port) else { return nil }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-_:%"))
        guard host.unicodeScalars.allSatisfy({ allowed.contains($0) }) else { return nil }
        // A bare word is a name to search for, not an address, unless it looks like a host.
        if username == nil, port == ConnectionProfile.defaultPort, !host.contains("."), !host.contains(":"),
           host.lowercased() != "localhost" {
            return nil
        }
        return Address(username: username, host: host, port: port)
    }

    /// Higher is better; nil when `query` does not match. Prefix beats substring beats
    /// letters in order.
    public static func score(_ query: String, _ candidate: String) -> Int? {
        let q = query.lowercased()
        let c = candidate.lowercased()
        guard !q.isEmpty else { return 0 }
        if c == q { return 1000 }
        if c.hasPrefix(q) { return 800 - min(c.count, 200) }
        if c.contains(q) { return 600 - min(c.count, 200) }
        var index = c.startIndex
        var gaps = 0
        for character in q {
            guard let found = c[index...].firstIndex(of: character) else { return nil }
            gaps += c.distance(from: index, to: found)
            index = c.index(after: found)
        }
        return max(1, 400 - gaps * 10 - min(c.count, 200))
    }

    /// Saved devices matching `query` by name or address, best first; recent first on ties.
    public static func matches(_ query: String, in profiles: [ConnectionProfile]) -> [ConnectionProfile] {
        let query = query.trimmingCharacters(in: .whitespaces)
        let scored = profiles.compactMap { profile -> (profile: ConnectionProfile, score: Int)? in
            let fields = [profile.name, profile.host, profile.endpoint, "\(profile.username)@\(profile.host)"]
                + profile.routes.map(\.host)
            guard let best = fields.compactMap({ score(query, $0) }).max() else { return nil }
            return (profile: profile, score: best)
        }
        return scored.sorted { lhs, rhs in
            if lhs.score != rhs.score { return lhs.score > rhs.score }
            let left = lhs.profile.lastConnectedAt ?? .distantPast
            let right = rhs.profile.lastConnectedAt ?? .distantPast
            if left != right { return left > right }
            return lhs.profile.name.localizedStandardCompare(rhs.profile.name) == .orderedAscending
        }.map(\.profile)
    }

    /// A saved remote program of one device, found by ⌘K; shown as "Excel · 办公机".
    public struct ProgramMatch: Equatable, Sendable, Identifiable {
        public var profileID: UUID
        public var deviceName: String
        public var app: RemoteApp
        /// One of its windows is open now: ↩ switches to it.
        public var isRunning: Bool
        /// The device did not answer its last check.
        public var isOffline: Bool

        public var id: String { "\(profileID.uuidString)/\(app.id.uuidString)" }
        public var title: String { "\(app.displayName) · \(deviceName)" }
    }

    /// Saved remote programs of every device whose name matches `query`, best first; on a tie a
    /// running one, then an online device, then the recently used device. An empty query lists none.
    public static func programMatches(_ query: String, in profiles: [ConnectionProfile],
                                      isRunning: (UUID, RemoteApp) -> Bool = { _, _ in false },
                                      isOffline: (UUID) -> Bool = { _ in false }) -> [ProgramMatch] {
        let query = query.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { return [] }
        var scored: [(match: ProgramMatch, score: Int, used: Date)] = []
        for profile in profiles {
            for app in profile.remoteApps {
                let fields = [app.displayName, "\(app.displayName) \(profile.name)"]
                guard let best = fields.compactMap({ score(query, $0) }).max() else { continue }
                let match = ProgramMatch(profileID: profile.id, deviceName: profile.name, app: app,
                                         isRunning: isRunning(profile.id, app), isOffline: isOffline(profile.id))
                scored.append((match, best, profile.lastConnectedAt ?? .distantPast))
            }
        }
        return scored.sorted { lhs, rhs in
            if lhs.score != rhs.score { return lhs.score > rhs.score }
            if lhs.match.isRunning != rhs.match.isRunning { return lhs.match.isRunning }
            if lhs.match.isOffline != rhs.match.isOffline { return !lhs.match.isOffline }
            if lhs.used != rhs.used { return lhs.used > rhs.used }
            return lhs.match.deviceName.localizedStandardCompare(rhs.match.deviceName) == .orderedAscending
        }.map(\.match)
    }

    /// The saved device already at `address`, if any.
    public static func saved(_ address: Address, in profiles: [ConnectionProfile]) -> ConnectionProfile? {
        profiles.first { profile in
            !profile.tunnel.enabled && profile.host.caseInsensitiveCompare(address.host) == .orderedSame
                && profile.port == address.port
                && (address.username == nil || profile.username == address.username)
        }
    }

    /// A new device with default settings for `address`.
    public static func profile(for address: Address, defaultUsername: String) -> ConnectionProfile {
        ConnectionProfile(name: address.host, host: address.host, port: address.port,
                          username: address.username ?? defaultUsername)
    }

    /// The user name most saved devices use, for an address typed without one.
    public static func usualUsername(in profiles: [ConnectionProfile], fallback: String) -> String {
        let counts = Dictionary(profiles.map(\.username).filter { !$0.isEmpty }.map { ($0, 1) }, uniquingKeysWith: +)
        return counts.max { $0.value == $1.value ? $0.key > $1.key : $0.value < $1.value }?.key ?? fallback
    }
}
