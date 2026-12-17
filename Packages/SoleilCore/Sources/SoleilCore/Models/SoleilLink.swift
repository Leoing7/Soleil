import Foundation

/// `soleil://<action>/<device>` or `soleil://<action>?device=<device>`, where the device
/// is a saved device's id or exact name (`terminal` and `ssh-files`: a Host alias in `~/.ssh/config`). Links never carry an address, a user name or a
/// password and never create a connection that is not saved.
public struct SoleilLink: Equatable, Sendable {
    public static let scheme = "soleil"
    /// Links written for the app's earlier name keep working.
    public static let acceptedSchemes: Set<String> = [scheme, "leordp"]

    public enum Action: String, CaseIterable, Sendable {
        case connect, wake, files, disconnect
        /// SSH tool: the target is a Host alias from `~/.ssh/config`, not a device.
        case terminal
        case sshFiles = "ssh-files"

        public var title: String {
            switch self {
            case .connect: return "连接"
            case .wake: return "唤醒"
            case .files: return "打开文件窗口"
            case .disconnect: return "断开"
            case .terminal: return "打开终端"
            case .sshFiles: return "打开 SSH 文件窗口"
            }
        }

        /// Whether the link names an SSH host instead of a saved device.
        public var isSSH: Bool { self == .terminal || self == .sshFiles }
    }

    public enum Resolution: Equatable, Sendable {
        case found(ConnectionProfile)
        case notFound
        /// Several devices share that name; use the id instead.
        case ambiguous
    }

    public var action: Action
    public var device: String

    /// Query keys that would describe a new connection; a link with any of them is refused.
    static let forbiddenKeys: Set<String> = ["host", "address", "port", "user", "username", "password", "pass",
                                             "domain", "gateway"]

    public static func parse(_ url: URL) -> SoleilLink? {
        guard let urlScheme = url.scheme?.lowercased(), acceptedSchemes.contains(urlScheme),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let action = Action(rawValue: (components.host ?? "").lowercased()) else { return nil }
        let items = components.queryItems ?? []
        guard !items.contains(where: { forbiddenKeys.contains($0.name.lowercased()) }) else { return nil }
        let fromPath = components.path.split(separator: "/").first.map(String.init)?.removingPercentEncoding
        let fromQuery = items.first { ["device", "id", "name"].contains($0.name.lowercased()) }?.value
        guard let device = (fromQuery ?? fromPath)?.trimmingCharacters(in: .whitespaces), !device.isEmpty,
              device.count <= 256, !device.containsControlCharacter else { return nil }
        return SoleilLink(action: action, device: device)
    }

    public static func resolve(_ device: String, in profiles: [ConnectionProfile]) -> Resolution {
        if let id = UUID(uuidString: device), let profile = profiles.first(where: { $0.id == id }) {
            return .found(profile)
        }
        let named = profiles.filter { $0.name.compare(device, options: [.caseInsensitive, .widthInsensitive]) == .orderedSame }
        switch named.count {
        case 0: return .notFound
        case 1: return .found(named[0])
        default: return .ambiguous
        }
    }

    /// The link for a saved device, by id (names can change).
    public static func url(_ action: Action, for profile: ConnectionProfile) -> URL {
        var components = URLComponents()
        components.scheme = scheme
        components.host = action.rawValue
        components.path = "/" + profile.id.uuidString
        return components.url!
    }
}
