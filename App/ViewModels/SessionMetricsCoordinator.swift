import AppKit
import SoleilCore
import Observation

struct SessionMetricsSnapshot: Sendable {
    let session: MetricsSessionReference
    let latestSample: MetricsSample?
    let engineStats: EngineStats?
    let recentRecords: [MetricsRecord]
    let autoDetect: EngineAutoDetect?
    let remoteLoadAvailability: RemoteLoadAvailability
    let width: Int?
    let height: Int?
    let endedAt: Date?
    let inputStatus: SessionInputStatus

    var keyboardMode: SessionKeyboardMode? { inputStatus.keyboardMode }

    var pixelAlignment: PixelAlignment? {
        PixelAlignment(pixelDensity: session.pixelDensity, remoteWidth: width, remoteHeight: height,
                       engine: engineStats)
    }
}

@MainActor
@Observable
final class SessionMetricsCoordinator {
    let store: MetricsStore
    @ObservationIgnored private let localSampler = LocalMetricsSampler()
    @ObservationIgnored private var workspaceObserver: MetricsWorkspaceObserver?
    @ObservationIgnored private var finalizing: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored var onKeyboardModeChange: ((SessionMetricsSnapshot) -> Void)?
    private var latest: [UUID: LiveSession] = [:]

    fileprivate enum Write: Sendable {
        case record(MetricsRecord)
        case connectionTiming(ConnectionTiming)
        case finish(Date, MetricsDisconnectReason, maximumAge: TimeInterval)
    }

    @MainActor
    @Observable
    fileprivate final class LiveSession {
        let reference: MetricsSessionReference
        let profile: ConnectionProfile
        let enginePID: Int32
        var sshPID: Int32?
        var controlPath: String?
        var latestSample: MetricsSample?
        var engineStats: EngineStats?
        var recentRecords: [MetricsRecord] = []
        var autoDetect: EngineAutoDetect?
        var remote: RemoteLoadReading
        var width: Int?
        var height: Int?
        var endedAt: Date?
        var inputStatus = SessionInputStatus()

        @ObservationIgnored var connectionTiming: ConnectionTimingCapture?
        @ObservationIgnored var currentLocal: MetricsSample?
        @ObservationIgnored var lastEngineAt: ContinuousClock.Instant?
        let preconnectionLatency: PreconnectionLatency?
        @ObservationIgnored var didRecordDisconnect = false
        @ObservationIgnored var rateLimiter = MetricsEventRateLimiter()
        @ObservationIgnored var localTask: Task<Void, Never>?
        @ObservationIgnored var remoteTask: Task<Void, Never>?
        @ObservationIgnored var diagnosticsTask: Task<Void, Never>?
        /// Round trip to the RDP host (direct) or the SSH server (tunnels), measured during the session.
        @ObservationIgnored var pathProbe: (milliseconds: Double, at: ContinuousClock.Instant, source: PathProbeSource)?
        @ObservationIgnored var probeTask: Task<Void, Never>?
        @ObservationIgnored let writer: AsyncStream<Write>.Continuation
        @ObservationIgnored let writerTask: Task<Void, Never>

        init(profile: ConnectionProfile, reference: MetricsSessionReference, enginePID: Int32, sshPID: Int32?,
             controlPath: String?, preconnectionLatency: PreconnectionLatency?, writer: AsyncStream<Write>.Continuation, writerTask: Task<Void, Never>) {
            self.profile = profile
            self.reference = reference
            self.enginePID = enginePID
            self.sshPID = sshPID
            self.controlPath = controlPath
            self.preconnectionLatency = preconnectionLatency
            self.writer = writer
            self.writerTask = writerTask
            remote = RemoteLoadReading(RemoteLoadSampler.availability(for: profile, controlPath: controlPath))
        }

        func append(_ proposed: MetricsRecord) {
            let record = MetricsRedaction.record(proposed)
            switch record {
            case .sample(let sample): latestSample = sample
            case .event(let event):
                guard rateLimiter.allows(event) else { return }
                if event.kind == .disconnected { didRecordDisconnect = true }
            }
            if recentRecords.count >= 1_000 { recentRecords.removeFirst(100) }
            recentRecords.append(record)
            writer.yield(.record(record))
        }

        func sample(engine: EngineStats? = nil) {
            var sample = currentLocal ?? MetricsSample()
            sample.time = Date()
            sample.engine = engine
            sample.remote = remote.metrics
            sample.preconnectionLatency = preconnectionLatency
            if let probe = pathProbe, probe.at.duration(to: .now) < .seconds(15), sample.network != nil {
                sample.network?.probeRttMs = probe.milliseconds
                sample.network?.probeSource = probe.source
                let age = probe.at.duration(to: .now).components
                sample.network?.probeMeasuredAt = sample.time.addingTimeInterval(
                    -(Double(age.seconds) + Double(age.attoseconds) / 1e18))
            }
            append(.sample(sample))
        }

        func setLocal(_ sample: MetricsSample) {
            if let prior = currentLocal?.network, let network = sample.network,
               prior.available != network.available || prior.interfaceName != network.interfaceName
                   || prior.interfaceType != network.interfaceType {
                let detail = network.available ? network.interfaceName ?? "online" : "offline"
                append(.event(MetricsEvent(kind: .networkChange, detail: detail)))
            }
            currentLocal = sample
            // Engine reports own the normal cadence; use a local heartbeat while the engine is quiet.
            if lastEngineAt.map({ $0.duration(to: .now) >= .milliseconds(1_250) }) != false {
                self.sample()
            }
        }

        var snapshot: SessionMetricsSnapshot {
            SessionMetricsSnapshot(session: reference, latestSample: latestSample, engineStats: engineStats,
                recentRecords: recentRecords,
                autoDetect: autoDetect, remoteLoadAvailability: remote.availability, width: width, height: height,
                endedAt: endedAt, inputStatus: inputStatus)
        }
    }

    init(store: MetricsStore = MetricsStore()) {
        self.store = store
        let maximumAge = Self.retentionAge
        Task { await store.prune(maximumAge: maximumAge) }
        workspaceObserver = MetricsWorkspaceObserver { [weak self] kind in
            guard let self else { return }
            for (id, live) in self.latest where live.endedAt == nil { self.record(kind, for: id) }
        }
    }

    private static var retentionAge: TimeInterval {
        TimeInterval(max(1, AppSettings.metricsRetentionDays)) * 24 * 60 * 60
    }

    func start(profile: ConnectionProfile, session: any RDPSession, logFileURL: URL?, sshPID: Int32? = nil,
               controlPath: String? = nil, preconnectionLatency: PreconnectionLatency? = nil, routeName: String? = nil, routeID: UUID? = nil,
               connectionTiming: ConnectionTimingCapture? = nil) {
        if latest[profile.id]?.endedAt == nil, latest[profile.id] != nil {
            finish(for: profile.id, outcome: SessionOutcome(code: 145, terminatedByUser: true))
        }
        let route: MetricsSessionReference.Route = switch ReachabilityTarget.forProfile(profile) {
        case .rdp: .direct
        case .ssh: .sshTunnel
        case .viaJumpHost: .jumpHost
        }
        let reference = MetricsSessionReference(profileID: profile.id, route: route,
            troubleshooting: profile.diagnostics.troubleshootNextConnection,
            desktopScalePercent: profile.display.desktopScalePercent, routeName: routeName, routeID: routeID,
              pixelDensity: profile.display.pixelDensity)
        let interval: Duration = reference.troubleshooting ? .milliseconds(250) : .seconds(1)
        let (writes, writer) = AsyncStream<Write>.makeStream(bufferingPolicy: .bufferingNewest(2_048))
        let store = self.store
        let writerTask = Task.detached(priority: .utility) {
            await store.start(reference, logFileURL: logFileURL, nominalInterval: interval,
                              connectionTiming: connectionTiming?.timing)
            for await write in writes {
                switch write {
                case .record(let record):
                    if let note = await store.append(record, to: reference.id) { session.appendNote(note) }
                case .connectionTiming(let timing):
                    await store.updateConnectionTiming(timing, for: reference.id)
                case .finish(let endDate, let reason, let maximumAge):
                    await store.finish(reference.id, endedAt: endDate, reason: reason, maximumAge: maximumAge)
                }
            }
        }
        let live = LiveSession(profile: profile, reference: reference, enginePID: session.processIdentifier,
                               sshPID: sshPID, controlPath: controlPath, preconnectionLatency: preconnectionLatency,
                               writer: writer, writerTask: writerTask)
        live.connectionTiming = connectionTiming
        latest[profile.id] = live
        trimEndedSnapshots()
        startLocalSampling(live)
        startRemoteSampling(live)
        startPathProbing(live)
        let logs = session.diagnosticLogs
        live.diagnosticsTask = Task { [weak live] in
            for await event in logs { live?.append(.event(event)) }
        }
    }

    func updateTunnel(for profileID: UUID, sshPID: Int32?, controlPath: String?) {
        guard let live = latest[profileID], live.endedAt == nil else { return }
        live.sshPID = sshPID
        guard live.controlPath != controlPath else { return }
        live.controlPath = controlPath
        live.remoteTask?.cancel()
        live.remote = RemoteLoadReading(RemoteLoadSampler.availability(for: live.profile, controlPath: controlPath))
        startRemoteSampling(live)
    }

    func consume(_ event: EngineEvent, for profileID: UUID) {
        guard let live = latest[profileID], live.endedAt == nil else { return }
        switch event {
        case .connecting:
            live.inputStatus.consume(event)
            record(.connecting, for: profileID)
        case let .connected(width, height):
            live.inputStatus.consume(event)
            live.width = width
            live.height = height
            record(.connected, for: profileID)
        case .reconnecting(let attempt, let max, let delayMs):
            live.inputStatus.consume(event)
            live.append(.event(MetricsEvent(kind: .reconnecting, detail: "\(attempt)/\(max)/\(delayMs)")))
        case .reconnected:
            live.inputStatus.consume(event)
            record(.reconnected, for: profileID)
        case .disconnected:
            live.inputStatus.consume(event)
            record(.disconnected, for: profileID)
        case .stats(var stats):
            if live.reference.route != .direct { stats.loopback = true }
            live.lastEngineAt = .now
            live.engineStats = stats
            if let width = stats.width { live.width = width }
            if let height = stats.height { live.height = height }
            live.sample(engine: stats)
        case .autodetect(let value):
            live.autoDetect = value
            record(.autodetect, for: profileID)
        case let .keyboardMode(mode, reason):
            let previous = live.inputStatus.keyboardMode
            live.inputStatus.consume(event)
            if previous != live.inputStatus.keyboardMode && (previous != nil || mode == .text || reason != nil) {
                onKeyboardModeChange?(live.snapshot)
            }
        case .inputSource, .exit:
            live.inputStatus.consume(event)
        case .connectionPhase(let phase, let elapsedMs):
            live.connectionTiming?.observe(phase, elapsedMs: elapsedMs)
            if let timing = live.connectionTiming?.timing { live.writer.yield(.connectionTiming(timing)) }
        case .drop, .hotkey, .systemShortcuts, .remoteAppFailed, .cropFocus,
             .railWindow, .railWindowClosed, .railWindowIcon, .railLaunchSent, .clipTransfer, .aiUserInput: break
        }
    }

    func record(_ kind: MetricsEvent.Kind, for profileID: UUID) {
        guard let live = latest[profileID], live.endedAt == nil else { return }
        live.append(.event(MetricsEvent(kind: kind)))
    }

    func consumeLogLine(_ line: String, for profileID: UUID) {
        guard let live = latest[profileID], live.endedAt == nil,
              let event = EngineDiagnosticEvent.parse(line) else { return }
        live.append(.event(event))
    }

    func finish(for profileID: UUID, outcome: SessionOutcome, drainDiagnostics: Bool = true) {
        guard let live = latest[profileID], live.endedAt == nil else { return }
        live.inputStatus = SessionInputStatus()
        if !live.didRecordDisconnect { record(.disconnected, for: profileID) }
        let endedAt = Date()
        live.endedAt = endedAt
        live.localTask?.cancel()
        live.remoteTask?.cancel()
        live.probeTask?.cancel()
        if !drainDiagnostics { live.diagnosticsTask?.cancel() }
        let reason = MetricsDisconnectReason(outcome: outcome)
        let maximumAge = Self.retentionAge
        let sampler = localSampler
        let sessionID = live.reference.id
        finalizing[sessionID] = Task { [weak self] in
            await live.localTask?.value
            await sampler.remove(sessionID)
            await live.diagnosticsTask?.value
            live.writer.yield(.finish(endedAt, reason, maximumAge: maximumAge))
            live.writer.finish()
            await live.writerTask.value
            self?.finalizing[sessionID] = nil
        }
    }

    func snapshot(for profileID: UUID) -> SessionMetricsSnapshot? { latest[profileID]?.snapshot }

    /// Waits for finished sessions enqueued here to flush before leaving the app.
    func waitForFinishedSessions() async {
        let pending = Array(finalizing.values)
        for task in pending { await task.value }
    }

    private func trimEndedSnapshots() {
        let ended = latest.values.filter { $0.endedAt != nil }.sorted { $0.reference.startedAt > $1.reference.startedAt }
        for live in ended.dropFirst(16) { latest[live.reference.profileID] = nil }
    }

    private func startLocalSampling(_ live: LiveSession) {
        let sampler = localSampler
        live.localTask = Task { [weak live] in
            while !Task.isCancelled {
                guard let id = live?.reference.id, let pid = live?.enginePID else { return }
                let result = await sampler.sample(for: id, enginePID: pid, sshPID: live?.sshPID)
                guard !Task.isCancelled else { return }
                live?.setLocal(result)
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
        }
    }

    /// Through an SSH tunnel the engine only reaches the local forward, so its TCP round trip says nothing about
    /// the network and the card fell back to the latency measured before connecting. Measure the round trip to the
    /// SSH server every 5 s instead. Never the RDP port: a second RDP connection can end the user's session.
    private func startPathProbing(_ live: LiveSession) {
        let profile = live.profile
        let fixed: LocalForwardPeer.Peer?
        switch ReachabilityTarget.forProfile(profile) {
        case .ssh(let host, let port) where !host.isEmpty:
            fixed = LocalForwardPeer.Peer(host: host, port: port)
        case .rdp(let host, _) where SessionProbeTarget.isLoopback(host):
            // A forward another app owns (SSH Deck, ssh -L): probe the SSH server it is connected to.
            fixed = nil
        case .rdp(let host, _) where !host.isEmpty:
            // Direct: ping only (port 0). A TCP probe here would open a second RDP connection.
            fixed = LocalForwardPeer.Peer(host: host, port: 0)
        default:
            return
        }
        live.probeTask = Task { [weak live] in
            var target = fixed
            var lookups = 0
            while !Task.isCancelled {
                if fixed == nil, target == nil || lookups % 12 == 0 {
                    target = await LocalForwardPeer.resolve(port: profile.port, rdpPort: profile.port)
                }
                lookups += 1
                if let target, let reading = await Self.pathRoundTrip(target), !Task.isCancelled {
                    live?.pathProbe = (reading.milliseconds, .now, reading.source)
                } else if fixed == nil {
                    target = nil
                }
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }
    }

    /// Ping first: a TUN-mode proxy answers TCP handshakes itself. The handshake is the fallback for SSH
    /// servers that drop ICMP; a target with port 0 (an RDP host) is only pinged.
    private nonisolated static func pathRoundTrip(
        _ target: LocalForwardPeer.Peer
    ) async -> (milliseconds: Double, source: PathProbeSource)? {
        // Port 0 marks the RDP host of a direct connection; anything else is an SSH server.
        if let milliseconds = await PingProbe.probe(host: target.host) {
            return (milliseconds, target.port > 0 ? .jumpPing : .hostPing)
        }
        guard target.port > 0 else { return nil }
        if case .reachable(let milliseconds) = await TCPProbe.probe(host: target.host, port: target.port,
                                                                  timeout: .seconds(2)) {
            return (Double(milliseconds), .jumpHandshake)
        }
        return nil
    }

    private func startRemoteSampling(_ live: LiveSession) {
        guard live.remote.availability == .checking else { return }
        let sampler = RemoteLoadSampler()
        live.remoteTask = Task { [weak live] in
            while !Task.isCancelled {
                guard let profile = live?.profile else { return }
                let next = ContinuousClock.now + .seconds(5)
                let reading = await sampler.sample(profile: profile, controlPath: live?.controlPath)
                guard !Task.isCancelled else { return }
                live?.remote = reading
                if reading.availability == .unsupported { return }
                do { try await ContinuousClock().sleep(until: next) } catch { return }
            }
        }
    }
}

@MainActor
private final class MetricsWorkspaceObserver: NSObject {
    private let onEvent: (MetricsEvent.Kind) -> Void

    init(onEvent: @escaping (MetricsEvent.Kind) -> Void) {
        self.onEvent = onEvent
        super.init()
        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(self, selector: #selector(willSleep), name: NSWorkspace.willSleepNotification, object: nil)
        center.addObserver(self, selector: #selector(didWake), name: NSWorkspace.didWakeNotification, object: nil)
    }

    @objc private func willSleep(_ notification: Notification) { onEvent(.sleep) }
    @objc private func didWake(_ notification: Notification) { onEvent(.wake) }
}
