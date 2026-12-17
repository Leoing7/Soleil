import Foundation
import Network

/// Identifies an RDP service across saved devices and the route selected for a launch.
public struct SessionProbeTarget: Equatable, Sendable {
    let host: String
    let port: Int
    let sshHost: String?
    let resolvedAddress: String?
    let usesTunnel: Bool

    public init(_ profile: ConnectionProfile, resolvedAddress: String? = nil) {
        host = Self.normalized(profile.host)
        port = profile.port
        sshHost = profile.tunnel.isConfigured ? Self.normalized(profile.tunnel.serverHost) : nil
        self.resolvedAddress = resolvedAddress.map(Self.normalized)
        usesTunnel = profile.tunnel.enabled
    }

    public var namesToResolve: [String] {
        [host, sshHost].compactMap { value in
            guard let value, !value.isEmpty, !DiagnosticEndpoint.isIP(value), !Self.isLoopback(value) else { return nil }
            return value
        }
    }

    public func matches(_ other: Self, addresses: [String: Set<String>]) -> Bool {
        // An external forward can use a different local port for the same SSH host.
        if let sshHost, let otherSSH = other.sshHost, hostsMatch(sshHost, otherSSH, addresses: addresses) {
            return true
        }
        guard port == other.port else { return false }
        if usesTunnel, other.usesTunnel, Self.isLoopback(host), Self.isLoopback(other.host) {
            // Each loopback address is relative to its own SSH server.
            return false
        }
        return hostsMatch(resolvedAddress ?? host, other.resolvedAddress ?? other.host, addresses: addresses)
            || (!host.isEmpty && host == other.host)
    }

    private func hostsMatch(_ lhs: String, _ rhs: String, addresses: [String: Set<String>]) -> Bool {
        guard !lhs.isEmpty, !rhs.isEmpty else { return false }
        return lhs == rhs || (Self.isLoopback(lhs) && Self.isLoopback(rhs))
            || !(addresses[lhs, default: [lhs]].isDisjoint(with: addresses[rhs, default: [rhs]]))
    }

    /// A tunnel or local forward can only be timed by contacting the RDP service through the forward.
    public func measureBeforeConnecting(tunnelPort: Int?, hasMatchingSession: Bool,
                                        probe: RouteResolver.Probe = { await RDPProbe.probe(host: $0, port: $1, timeout: $2) })
        async -> PreconnectionLatency? {
        guard !hasMatchingSession, !Task.isCancelled else { return nil }
        let endpoint: (String, Int)
        if usesTunnel, let tunnelPort {
            endpoint = ("127.0.0.1", tunnelPort)
        } else if !usesTunnel, Self.isLoopback(resolvedAddress ?? host) {
            endpoint = (resolvedAddress ?? host, port)
        } else {
            return nil
        }
        guard case .reachable(let milliseconds) = await probe(endpoint.0, endpoint.1, .milliseconds(1750)),
              !Task.isCancelled else { return nil }
        return PreconnectionLatency(milliseconds: milliseconds, measuredAt: .now)
    }

    public static func resolve(_ names: Set<String>) async -> [String: Set<String>] {
        await withTaskGroup(of: (String, Set<String>).self) { group in
            for name in names {
                group.addTask {
                    let values = await ConnectionDiagnostics.addresses(name, timeout: .milliseconds(750))
                    return (name, Set(values.map(Self.normalized)))
                }
            }
            var addresses: [String: Set<String>] = [:]
            for await (name, values) in group where !values.isEmpty { addresses[name] = values }
            return addresses
        }
    }

    static func normalized(_ value: String) -> String {
        let host = (DiagnosticEndpoint.normalizedHost(value) ?? value).lowercased()
        if let ip = Network.IPv4Address(host) { return ip.debugDescription }
        if let ip = IPv6Address(host) { return ip.debugDescription }
        return host.hasSuffix(".") ? String(host.dropLast()) : host
    }

    public static func isLoopback(_ host: String) -> Bool {
        if host == "localhost" || Network.IPv4Address(host)?.rawValue.first == 127 { return true }
        return IPv6Address(host).map { $0.debugDescription == "::1" } ?? false
    }
}
