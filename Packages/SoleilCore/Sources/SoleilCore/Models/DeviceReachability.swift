import Foundation

extension ReachabilityTarget {
    public var tcpEndpoint: (host: String, port: Int)? {
        switch self {
        case let .rdp(host, port), let .ssh(host, port): return (host, port)
        case .viaJumpHost: return nil
        }
    }
}

/// The latest reading for a saved device and the endpoint it describes.
public struct DeviceReachability: Equatable, Sendable {
    public enum State: Equatable, Sendable {
        case unchecked
        case checking
        case measured(ProbeResult, at: Date)
        case connected
    }

    public let target: ReachabilityTarget
    public let state: State
    /// The SSH server answers but its remote desktop port does not.
    public let remoteDesktopNotResponding: Bool

    public init(target: ReachabilityTarget, state: State, remoteDesktopNotResponding: Bool = false) {
        self.target = target
        self.state = state
        self.remoteDesktopNotResponding = remoteDesktopNotResponding && state != .connected
    }

    public var latestResult: ProbeResult? {
        if case let .measured(result, _) = state { return result }
        return nil
    }

    public var checkedAt: Date? {
        if case let .measured(_, time) = state { return time }
        return nil
    }

    public var latencyMilliseconds: Int? {
        if case let .reachable(latency) = latestResult { return latency }
        return nil
    }

    /// A reachable SSH endpoint only establishes that the tunnel entry is up.
    public var isOnline: Bool {
        if state == .connected { return true }
        if case .rdp = target, latestResult?.isReachable == true { return true }
        return false
    }
}
