import Foundation

/// The tunnels page's groups: the user's named groups in name order, then 未分组.
public enum SSHTunnelGroups {
    public static let maximumNameLength = 40

    public struct Group: Equatable, Sendable {
        /// "" is 未分组.
        public var name: String
        public var tunnels: [SSHTunnelDefinition]

        public var title: String { name.isEmpty ? "未分组" : name }
    }

    /// A typed group name as stored: trimmed, one line, at most `maximumNameLength` characters.
    public static func normalized(_ name: String) -> String {
        let line = name.split(whereSeparator: \.isNewline).joined(separator: " ")
        return String(line.trimmingCharacters(in: .whitespaces).prefix(maximumNameLength))
    }

    /// Named groups sorted by name, 未分组 last; inside a group by host, then name.
    public static func grouped(_ tunnels: [SSHTunnelDefinition]) -> [Group] {
        let byName = Dictionary(grouping: tunnels) { normalized($0.group) }
        let names = byName.keys.filter { !$0.isEmpty }
            .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            + (byName[""] == nil ? [] : [""])
        return names.map { name in
            Group(name: name, tunnels: byName[name, default: []].sorted {
                let host = $0.host.localizedStandardCompare($1.host)
                if host != .orderedSame { return host == .orderedAscending }
                return $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending
            })
        }
    }

    /// Every named group in use, sorted.
    public static func names(_ tunnels: [SSHTunnelDefinition]) -> [String] {
        Set(tunnels.map { normalized($0.group) }).filter { !$0.isEmpty }
            .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }
}
