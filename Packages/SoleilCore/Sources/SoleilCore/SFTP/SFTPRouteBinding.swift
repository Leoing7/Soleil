import Foundation

/// The saved SSH route authorized for a browser connection or transfer.
public struct SFTPRouteBinding: Equatable, Sendable {
    public let profileID: UUID
    public let options: SSHTunnelOptions

    public init?(_ profile: ConnectionProfile) {
        guard profile.tunnel.isConfigured else { return nil }
        profileID = profile.id
        options = profile.tunnel
    }

    public func matches(_ current: ConnectionProfile?) -> Bool {
        current.flatMap(Self.init) == self
    }

    /// An existing connection can serve a transfer only when both still match the saved route.
    public func allows(_ transfer: Self, current: ConnectionProfile?) -> Bool {
        transfer == self && matches(current)
    }
}
