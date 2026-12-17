import Foundation

/// Keeps the configured device separate from the endpoint used for an individual launch.
public struct SessionRouteSelection: Hashable, Sendable {
    public let original: ConnectionProfile
    public let route: Route?

    public init(original: ConnectionProfile, route: Route? = nil) {
        self.original = original
        self.route = route
    }

    public var actual: ConnectionProfile {
        var profile = route?.applying(to: original) ?? original
        profile.routes = []
        profile.preferredRouteID = nil
        return profile
    }

    public var name: String? { route?.name.trimmingCharacters(in: .whitespacesAndNewlines) }

    public static func choices(for profile: ConnectionProfile) -> [Self] {
        if profile.routes.isEmpty { return [Self(original: profile)] }
        return profile.routes.filter(\.enabled).map { Self(original: profile, route: $0) }
    }

    public static func preview(for profile: ConnectionProfile) -> Self? {
        let enabled = choices(for: profile)
        if let fixed = profile.preferredRouteID { return enabled.first { $0.route?.id == fixed } }
        return enabled.first
    }

    /// Reuses the same target after a presentation or quality edit. Endpoint edits revoke the old selection.
    public func refreshed(in current: ConnectionProfile?) -> Self? {
        guard let current, original.id == current.id, original.security == current.security else { return nil }
        guard let candidate = Self.choices(for: current).first(where: { $0.route?.id == route?.id }),
              current.preferredRouteID == nil || current.preferredRouteID == candidate.route?.id,
              sameEndpoint(as: candidate) else { return nil }
        return candidate
    }

    public func sameEndpoint(as other: Self) -> Bool {
        let source = actual
        let destination = other.actual
        return original.id == other.original.id
            && SavedPasswords.binding(for: source) == SavedPasswords.binding(for: destination)
            && source.tunnel == destination.tunnel && source.security == destination.security
    }
}

public enum RouteResolver {
    public typealias Probe = @Sendable (String, Int, Duration) async -> ProbeResult
    public typealias TargetProbe = @Sendable (ReachabilityTarget, Duration) async -> ProbeResult

    public enum Resolution: Equatable, Sendable {
        case selected(SessionRouteSelection)
        case noReachableRoute
        case localNetworkDenied
        case cancelled
    }

    /// Initial connections preserve the legacy path, and a fixed route goes directly to the engine.
    /// A recovery probes the original route first and may choose another verified route in automatic mode.
    public static func resolve(_ profile: ConnectionProfile, recovering originalRoute: SessionRouteSelection? = nil,
                               probe: @escaping Probe) async -> Resolution {
        await resolve(profile, recovering: originalRoute, probing: { target, timeout in
            guard let endpoint = target.tcpEndpoint else { return .otherError }
            return await probe(endpoint.host, endpoint.port, timeout)
        })
    }

    /// By default an RDP route counts once its RDP server answers (`RDPProbe`): forwarders and TUN
    /// proxies accept any TCP connection at once. An SSH route counts once its SSH server accepts.
    public static func resolve(_ profile: ConnectionProfile, recovering originalRoute: SessionRouteSelection? = nil,
                               probing: @escaping TargetProbe = { await $0.probe(timeout: $1) ?? .otherError })
        async -> Resolution {
        guard !Task.isCancelled else { return .cancelled }
        let choices = SessionRouteSelection.choices(for: profile)
        let explicit = profile.routes.isEmpty || profile.preferredRouteID != nil
        if explicit, originalRoute == nil {
            return SessionRouteSelection.preview(for: profile).map(Resolution.selected) ?? .noReachableRoute
        }

        let ordered: [SessionRouteSelection]
        if explicit {
            ordered = SessionRouteSelection.preview(for: profile).map { [$0] } ?? []
        } else if let originalRoute,
                  let original = choices.first(where: { $0.route?.id == originalRoute.route?.id }) {
            ordered = [original] + choices.filter { $0.route?.id != originalRoute.route?.id }
        } else {
            ordered = choices
        }
        let targets = ordered.map { ReachabilityTarget.forProfile($0.actual) }
        let probedIndexes = targets.indices.filter { targets[$0].tcpEndpoint != nil }
        let deadline = ContinuousClock.now + .seconds(2)
        let outcome = await withTaskGroup(of: (Int, ProbeResult)?.self) { group in
            var pending = Set(probedIndexes)
            var answers: [Int: ProbeResult] = [:]
            if !pending.isEmpty {
                group.addTask {
                    try? await ContinuousClock().sleep(until: deadline, tolerance: .zero)
                    return nil
                }
            }
            for index in probedIndexes {
                let target = targets[index]
                group.addTask { (index, await probing(target, .seconds(1))) }
            }
            while !pending.isEmpty, !Task.isCancelled {
                guard let result = await group.next(), let (index, answer) = result else { break }
                pending.remove(index)
                answers[index] = answer
                if let best = probedIndexes.first(where: { answers[$0]?.isReachable == true }),
                   pending.allSatisfy({ $0 > best }) {
                    group.cancelAll()
                    return Resolution.selected(ordered[best])
                }
            }
            group.cancelAll()
            if Task.isCancelled { return Resolution.cancelled }
            if let best = probedIndexes.first(where: { answers[$0]?.isReachable == true }) {
                return Resolution.selected(ordered[best])
            }
            // Jump routes have no safe direct probe. Only initial automatic launch uses this fallback.
            if originalRoute == nil, let unchecked = targets.firstIndex(of: .viaJumpHost) {
                return Resolution.selected(ordered[unchecked])
            }
            return answers.values.contains(.localNetworkDenied) ? Resolution.localNetworkDenied : .noReachableRoute
        }
        return Task.isCancelled ? .cancelled : outcome
    }
}
