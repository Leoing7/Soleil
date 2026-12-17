import Foundation

/// The TCP endpoint available to the Mac before authenticating to a connection.
public enum ReachabilityTarget: Hashable, Sendable {
    case rdp(host: String, port: Int)
    case ssh(host: String, port: Int)
    case viaJumpHost

    public static func forProfile(_ profile: ConnectionProfile) -> Self {
        guard profile.tunnel.enabled else {
            return .rdp(host: profile.host.trimmingCharacters(in: .whitespaces), port: profile.port)
        }
        guard profile.tunnel.trimmedJumpHosts.isEmpty else { return .viaJumpHost }
        return .ssh(host: profile.tunnel.trimmedHost, port: profile.tunnel.port ?? 22)
    }
}
