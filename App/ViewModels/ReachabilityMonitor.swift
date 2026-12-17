import AppKit
import SoleilCore
import Network
import Observation

@MainActor
@Observable
final class ReachabilityMonitor {
    struct Inputs: Equatable {
        var profiles: [ConnectionProfile] = []
        var sessions: [UUID: SessionStatus] = [:]
        var enabled = false
    }

    private var inputs = Inputs()
    private var targets: [UUID: [ReachabilityTarget]] = [:]
    private var measuredTargets: [UUID: ReachabilityTarget] = [:]
    private var readings: [UUID: DeviceReachability.State] = [:]
    /// Devices whose SSH server answers while the remote desktop port does not.
    private var serviceDown: Set<UUID> = []
    private var sessionTargets: [UUID: SessionProbeTarget] = [:]
    private var addresses: [String: Set<String>] = [:]
    @ObservationIgnored private var resolving: Task<Void, Never>?
    /// Asks the SSH server whether its RDP port listens (tunnel devices); never prompts.
    @ObservationIgnored var remoteListening: (@MainActor @Sendable (ConnectionProfile) async -> Bool?)?
    private var isMonitoring = false
    @ObservationIgnored private weak var window: NSWindow?
    @ObservationIgnored private var regularTimer: Task<Void, Never>?
    @ObservationIgnored private var wakeTimer: Task<Void, Never>?
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    @ObservationIgnored private var receivedInitialPath = false
    @ObservationIgnored private var pending = Set<UUID>()
    @ObservationIgnored private var probes: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var wakeDeadline: [UUID: ContinuousClock.Instant] = [:]

    var canRefresh: Bool {
        isMonitoring && targets.keys.contains(where: canProbe)
    }

    var onlineDeviceCount: Int {
        targets.keys.lazy.compactMap { self.latestStatus(for: $0) }.filter(\.isOnline).count
    }

    var hasLocalNetworkDenial: Bool {
        targets.keys.contains { latestStatus(for: $0)?.latestResult == .localNetworkDenied }
    }

    func latestStatus(for id: UUID) -> DeviceReachability? {
        guard inputs.enabled, let target = measuredTargets[id] ?? targets[id]?.first else { return nil }
        let sessionIDs = matchingSessions(for: id).union([id])
        let statuses = sessionIDs.compactMap { inputs.sessions[$0] }
        if statuses.contains(where: \.isEstablished) {
            return DeviceReachability(target: target, state: .connected)
        }
        if !statuses.isEmpty || sessionIDs.contains(where: { sessionTargets[$0] != nil }) {
            return DeviceReachability(target: target, state: .unchecked)
        }
        return DeviceReachability(target: target, state: readings[id] ?? .unchecked,
                                  remoteDesktopNotResponding: serviceDown.contains(id))
    }

    func update(_ newInputs: Inputs) {
        let priorInputs = inputs
        let previousTargets = targets
        let previousNames = namesToResolve
        let wasMonitoring = isMonitoring
        inputs = newInputs
        targets = Dictionary(newInputs.profiles.map { ($0.id, Self.targets(for: $0)) },
                             uniquingKeysWith: { _, latest in latest })

        for (id, target) in previousTargets where targets[id] != target {
            cancelProbe(for: id)
            readings[id] = nil
            measuredTargets[id] = nil
            wakeDeadline[id] = nil
            serviceDown.remove(id)
        }
        for id in newInputs.sessions.keys where priorInputs.sessions[id] == nil {
            cancelProbe(for: id)
            wakeDeadline[id] = nil
        }
        if !newInputs.enabled {
            serviceDown.removeAll()
            readings.removeAll()
            measuredTargets.removeAll()
            wakeDeadline.removeAll()
        }

        if namesToResolve != previousNames { resolveNames() }
        updateActivity()
        guard isMonitoring, wasMonitoring else { return }

        let priorProfiles = Dictionary(priorInputs.profiles.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let updated = newInputs.profiles.filter { priorProfiles[$0.id] != $0 }.map(\.id)
        let ended = priorInputs.sessions.keys.filter { newInputs.sessions[$0] == nil }
        enqueue(updated + ended)
    }

    func trackWindow(_ window: NSWindow?) {
        self.window = window
        updateActivity()
    }

    func refresh() {
        enqueue(targets.keys)
    }

    /// A manually woken device gets its normal endpoint checked every three
    /// seconds while the library is visible, for up to two minutes.
    func startWakePolling(for id: UUID) {
        guard inputs.enabled, canProbe(id) else { return }
        wakeDeadline[id] = ContinuousClock.now + .seconds(120)
        refreshWakingDevices()
    }

    func probeWakingDevice(_ id: UUID, target: ReachabilityTarget, timeout: Duration) async -> ProbeResult {
        let matching = matchingSessions(for: id).union([id])
        if matching.contains(where: { inputs.sessions[$0]?.isEstablished == true }) {
            return .reachable(latencyMilliseconds: 0)
        }
        guard resolving == nil, matching.allSatisfy({ sessionTargets[$0] == nil && inputs.sessions[$0] == nil })
        else { return .otherError }
        return await target.probe(timeout: timeout) ?? .otherError
    }

    private var canMonitorWindow: Bool {
        // A closed library view can start tracking its window before @AppStorage updates it.
        guard inputs.enabled, AppSettings.showsDeviceReachability, let window else { return false }
        return NSApp.isActive && !NSApp.isHidden && window.isVisible && !window.isMiniaturized
            && window.occlusionState.contains(.visible)
    }

    private func updateActivity() {
        let nowMonitoring = canMonitorWindow
        guard nowMonitoring != isMonitoring else { return }
        isMonitoring = nowMonitoring
        if nowMonitoring {
            startPathMonitor()
            regularTimer = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    guard let self else { return }
                    self.refresh()
                }
            }
            refreshWakingDevices(enqueueImmediately: false)
            refresh()
        } else {
            regularTimer?.cancel()
            regularTimer = nil
            wakeTimer?.cancel()
            wakeTimer = nil
            pathMonitor?.cancel()
            pathMonitor = nil
            pending.removeAll()
            for id in probes.keys { cancelProbe(for: id) }
        }
    }

    private func startPathMonitor() {
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        receivedInitialPath = false
        let identifier = ObjectIdentifier(monitor)
        monitor.pathUpdateHandler = { [weak self] _ in
            Task { @MainActor in
                guard let self, let current = self.pathMonitor, ObjectIdentifier(current) == identifier else { return }
                if self.receivedInitialPath { self.refresh() }
                self.receivedInitialPath = true
            }
        }
        monitor.start(queue: DispatchQueue.global(qos: .utility))
    }

    private func refreshWakingDevices(enqueueImmediately: Bool = true) {
        let now = ContinuousClock.now
        wakeDeadline = wakeDeadline.filter { $0.value > now && canProbe($0.key) }
        guard canMonitorWindow, !wakeDeadline.isEmpty else {
            wakeTimer?.cancel()
            wakeTimer = nil
            return
        }
        if enqueueImmediately { enqueue(wakeDeadline.keys) }
        if wakeTimer == nil {
            wakeTimer = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                    guard let self else { return }
                    self.refreshWakingDevices()
                }
            }
        }
    }

    private static func choices(for profile: ConnectionProfile) -> [SessionRouteSelection] {
        if profile.preferredRouteID == nil { return SessionRouteSelection.choices(for: profile) }
        return SessionRouteSelection.preview(for: profile).map { [$0] } ?? []
    }

    private static func targets(for profile: ConnectionProfile) -> [ReachabilityTarget] {
        var seen = Set<ReachabilityTarget>()
        return choices(for: profile).map { ReachabilityTarget.forProfile($0.actual) }.filter { seen.insert($0).inserted }
    }

    private var namesToResolve: Set<String> {
        guard !sessionTargets.isEmpty else { return [] }
        let candidates = inputs.profiles.flatMap { Self.choices(for: $0).map { SessionProbeTarget($0.actual) } }
        return Set((candidates + Array(sessionTargets.values)).flatMap(\.namesToResolve))
    }

    private func matchingSessions(for id: UUID) -> Set<UUID> {
        guard !sessionTargets.isEmpty, let profile = inputs.profiles.first(where: { $0.id == id }) else { return [] }
        let candidates = Self.choices(for: profile).map { SessionProbeTarget($0.actual) }
        return Set(sessionTargets.compactMap { sessionID, target in
            candidates.contains { $0.matches(target, addresses: addresses) } ? sessionID : nil
        })
    }

    private func resolveNames() {
        resolving?.cancel()
        resolving = nil
        let names = namesToResolve
        guard !names.isEmpty else {
            addresses.removeAll()
            return
        }
        // A probe already queued for a DNS alias must stop before any new socket is opened.
        for id in probes.keys { cancelProbe(for: id) }
        resolving = Task { [weak self] in
            let resolved = await SessionProbeTarget.resolve(names)
            guard !Task.isCancelled, let self else { return }
            self.addresses = resolved
            self.resolving = nil
            self.refresh()
        }
    }

    /// Reserve the endpoint before the engine starts. Drain outstanding library probes so
    /// a probe for any alias cannot race the launch.
    func hold(_ target: SessionProbeTarget, for id: UUID) async -> Bool {
        sessionTargets[id] = target
        let inFlight = Array(probes.values)
        for candidate in probes.keys { cancelProbe(for: candidate) }
        resolveNames()
        for probe in inFlight { await probe.value }
        while let resolving, !Task.isCancelled { await resolving.value }
        return sessionTargets.contains { otherID, other in
            id != otherID && target.matches(other, addresses: addresses)
        }
    }

    func release(_ id: UUID) {
        guard sessionTargets.removeValue(forKey: id) != nil else { return }
        refresh()
    }

    private func canProbe(_ id: UUID) -> Bool {
        resolving == nil && inputs.sessions[id] == nil && sessionTargets[id] == nil && matchingSessions(for: id).isEmpty
            && targets[id]?.contains(where: { $0.tcpEndpoint != nil }) == true
    }

    // The application-wide concurrency cap still applies when a device has several routes.
    // RDP targets wait for the RDP server's reply (`RDPProbe`): forwarders and TUN proxies accept any
    // TCP connection at once.
    nonisolated private static func probe(_ candidates: [ReachabilityTarget]) async -> (ReachabilityTarget, ProbeResult)? {
        let multiple = candidates.count > 1
        let deadline = ContinuousClock.now + .seconds(2)
        var fallback: (ReachabilityTarget, ProbeResult)?
        for target in candidates {
            let remaining = ContinuousClock.now.duration(to: deadline)
            guard remaining > .zero, !Task.isCancelled else { break }
            let timeout = multiple ? min(remaining, .seconds(1)) : remaining
            guard let result = await target.probe(timeout: timeout) else { continue }
            if result.isReachable { return (target, result) }
            if fallback == nil || result == .localNetworkDenied { fallback = (target, result) }
        }
        return fallback
    }

    private func enqueue(_ ids: some Sequence<UUID>) {
        guard isMonitoring, canMonitorWindow else { return }
        pending.formUnion(ids.filter(canProbe))
        runPendingProbes()
    }

    private func runPendingProbes() {
        while isMonitoring, canMonitorWindow, probes.count < 6 {
            let id = pending.first { wakeDeadline[$0] != nil && probes[$0] == nil }
                ?? pending.first { probes[$0] == nil }
            guard let id else { return }
            pending.remove(id)
            guard canProbe(id), let candidates = targets[id] else { continue }
            if readings[id] == nil { readings[id] = .checking }
            let rescue = inputs.profiles.first { $0.id == id }.flatMap { RDPServiceRescue.canDetect($0) ? $0 : nil }
            let remoteListening = remoteListening
            probes[id] = Task { [weak self] in
                let reading = await Self.probe(candidates)
                var down = false
                if let rescue, let reading, !Task.isCancelled {
                    down = await Self.remoteDesktopDown(rescue, reading: reading, remoteListening: remoteListening)
                }
                self?.probeFinished(for: id, reading: reading, serviceDown: down)
            }
        }
    }

    private func cancelProbe(for id: UUID) {
        pending.remove(id)
        // Retain its slot until TCPProbe has cancelled the socket and returned.
        probes[id]?.cancel()
        if readings[id] == .checking { readings[id] = nil }
    }

    /// A direct device whose RDP port fails while its SSH port answers, or a tunnel device
    /// whose SSH server says the RDP port is not listening.
    private static func remoteDesktopDown(_ profile: ConnectionProfile, reading: (ReachabilityTarget, ProbeResult),
                                          remoteListening: (@MainActor @Sendable (ConnectionProfile) async -> Bool?)?)
        async -> Bool {
        switch reading.0 {
        case .rdp:
            switch reading.1 {
            case .reachable, .localNetworkDenied, .cancelled: return false
            default:
                let ssh = await TCPProbe.probe(host: profile.tunnel.serverHost, port: profile.tunnel.port ?? 22,
                                               timeout: .milliseconds(1_500))
                return ssh.isReachable
            }
        case .ssh:
            guard reading.1.isReachable, let remoteListening else { return false }
            return await remoteListening(profile) == false
        case .viaJumpHost:
            return false
        }
    }

    private func probeFinished(for id: UUID, reading: (ReachabilityTarget, ProbeResult)?, serviceDown down: Bool = false) {
        probes[id] = nil
        if !Task.isCancelled, let (target, result) = reading, result != .cancelled, canMonitorWindow, canProbe(id) {
            measuredTargets[id] = target
            readings[id] = .measured(result, at: Date())
            if down { serviceDown.insert(id) } else { serviceDown.remove(id) }
            if result.isReachable { wakeDeadline[id] = nil }
        } else if readings[id] == .checking {
            readings[id] = nil
        }
        runPendingProbes()
    }
}
