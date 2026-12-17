import SoleilCore
import SwiftUI

struct PerformanceDiagnosticsWindow: View {
    let profileID: UUID
    let sessionID: UUID
    let profile: ConnectionProfile?
    let coordinator: SessionCoordinator
    let hud: PerformanceHUD

    @State private var exportRequest: MonitorDiagnosticsContext?
    /// Set when the window opened on a live session: it then moves on to the device's next session
    /// (changing quality reconnects as a new one) instead of turning into a replay of the old one.
    @State private var followedSessionID: UUID?

    private var shownSessionID: UUID { followedSessionID ?? sessionID }

    var body: some View {
        return PerformanceMonitorView(
            profileID: profileID, sessionID: shownSessionID, profileName: profile?.name ?? "远程设备",
            coordinator: coordinator, hud: hud,
            diagnostics: { context in
                AnyView(PerformanceDiagnosticFindings(context: context,
                    bandwidthLimitMbps: bandwidthLimit(for: snapshot)))
            },
            exportDiagnostics: exportAction
        )
        .id(shownSessionID)
        .onAppear {
            if let current = coordinator.metrics.snapshot(for: profileID),
               current.session.id == sessionID, current.endedAt == nil {
                followedSessionID = sessionID
            }
        }
        .onChange(of: coordinator.metrics.snapshot(for: profileID)?.session.id) { _, latest in
            guard followedSessionID != nil, let latest, latest != shownSessionID,
                  coordinator.metrics.snapshot(for: profileID)?.endedAt == nil else { return }
            followedSessionID = latest
        }
        .sheet(item: $exportRequest) { request in
            if let profile {
                DiagnosticExportView(profile: profile, session: request.session, logURL: request.logURL,
                                     store: coordinator.metrics.store, snapshot: snapshot)
            }
        }
    }

    private var snapshot: SessionMetricsSnapshot? {
        let current = coordinator.metrics.snapshot(for: profileID)
        return current?.session.id == shownSessionID ? current : nil
    }

    private var exportAction: ((MonitorDiagnosticsContext) -> Void)? {
        guard profile != nil else { return nil }
        return { request in exportRequest = request }
    }
}

private struct PerformanceDiagnosticFindings: View {
    let context: MonitorDiagnosticsContext
    let bandwidthLimitMbps: Double?
    @State private var findings: [DiagnosticFinding]?

    private struct Request: Equatable, Sendable {
        let id: UUID
        let range: ClosedRange<Date>
        let count: Int
        let latest: Date?
        let summary: MetricsSessionSummary?
        let bandwidthLimitMbps: Double?
    }

    var body: some View {
        let request = Request(id: context.id, range: context.range, count: context.records.count,
                              latest: context.records.last?.time, summary: context.summary,
                              bandwidthLimitMbps: bandwidthLimitMbps)
        GroupBox("诊断结论") {
            if let findings {
                DiagnosticFindingsView(findings: findings)
            } else {
                ProgressView("正在分析所选时段…").controlSize(.small)
            }
        }
        .task(id: request) {
            // A small delay coalesces rapid timeline scrubbing and avoids queueing work on each cursor move.
            do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
            let records = context.records
            let end = request.summary.map(\.endedAt).flatMap { request.range.contains($0) ? $0 : nil }
            let result = await Task.detached(priority: .utility) {
                DiagnosticsAnalyzer.analyze(records: records, in: request.range,
                    disconnectReason: request.summary?.disconnectReason, endedAt: end,
                    bandwidthLimitMbps: request.bandwidthLimitMbps)
            }.value
            if !Task.isCancelled { findings = result }
        }
    }
}

struct DeviceDiagnosticArchiveSheet: View {
    let profile: ConnectionProfile
    let snapshot: SessionMetricsSnapshot?
    let store: MetricsStore
    @Environment(\.dismiss) private var dismiss
    @State private var target: Target?

    private struct Target {
        let reference: MetricsSessionReference?
        let logURL: URL?
    }

    var body: some View {
        Group {
            if let target {
                DiagnosticExportView(profile: profile, session: target.reference, logURL: target.logURL,
                                     store: store, snapshot: snapshot)
            } else {
                VStack {
                    ProgressView("正在查找会话记录…")
                    Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                }
                .padding()
            }
        }
        .task {
            var reference = snapshot?.session
            if reference == nil { reference = await store.history(for: profile.id).first?.session }
            let logURL: URL?
            if let reference { logURL = await store.logFileURL(for: reference.id) }
            else { logURL = nil }
            if !Task.isCancelled { target = Target(reference: reference, logURL: logURL) }
        }
    }
}

struct ConnectionFailureDiagnosticsView: View {
    let failure: SessionFailure
    let profile: ConnectionProfile?
    let coordinator: SessionCoordinator
    @Environment(\.openWindow) private var openWindow
    @Environment(RemoteHosts.self) private var remoteHosts: RemoteHosts?
    @State private var diagnosticSheet: DiagnosticSheet?
    @State private var resolutionComplete = false
    @State private var matchedSession: MetricsSessionLogMatch?
    @State private var matchedSnapshot: SessionMetricsSnapshot?
    @State private var strongestFinding: DiagnosticFinding?

    private enum DiagnosticSheet: String, Identifiable {
        case check, export

        var id: Self { self }
    }

    var body: some View {
        errorSheet
            .sheet(item: $diagnosticSheet, content: sheetContent)
            .task(id: failure.id) { await analyzeFailure() }
    }

    private var errorSheet: ConnectionErrorSheet {
        var connectAnyway: (() -> Void)?
        var monitor: (() -> Void)?
        var diagnose: (() -> Void)?
        var export: (() -> Void)?
        var wakeAndRetry: (() -> Void)?
        var retryWhenOnline: (() -> Void)?
        if failure.canConnectWithoutWake { connectAnyway = { coordinator.connectWithoutWake(from: failure) } }
        if failure.reconnectDeadline == nil, let profile {
            if profile.wake.validationIssues(requireMAC: true).isEmpty {
                wakeAndRetry = { coordinator.wakeAndRetry(from: failure) }
            }
            let target = ReachabilityTarget.forProfile(failure.launchSelection?.actual ?? profile)
            if ErrorReport.isNetworkFailure(failure.error), target.tcpEndpoint != nil {
                retryWhenOnline = { coordinator.retryWhenNetworkReturns(from: failure) }
            }
        }
        if resolutionComplete { monitor = { openMonitor() } }
        if profile != nil {
            diagnose = { diagnosticSheet = .check }
            if resolutionComplete { export = { diagnosticSheet = .export } }
        }
        return ConnectionErrorSheet(
            failure: failure,
            onRecover: { coordinator.recover(from: failure) },
            onEdit: { coordinator.edit(failure.profileID) },
            onClose: coordinator.cancelSheet,
            onConnectAnyway: connectAnyway,
            onPerformanceMonitor: monitor,
            onDiagnose: diagnose,
            onExportDiagnostics: export,
            onWakeAndRetry: wakeAndRetry,
            onRetryWhenNetworkReturns: retryWhenOnline,
            strongestFinding: strongestFinding,
            rescue: rescue
        )
    }

    private var rescue: AnyView? {
        guard let profile else { return nil }
        let identity = HostIdentityChange(failure: failure, profile: profile)
        let rescueHosts = remoteHosts.flatMap { RemoteRescueFailureView.applies(to: failure, profile: profile) ? $0 : nil }
        guard identity != nil || rescueHosts != nil else { return nil }
        return AnyView(VStack(alignment: .leading, spacing: 12) {
            if let identity {
                HostIdentityChangeView(change: identity) { coordinator.retryAfterIdentityChange(failure) }
            }
            if let rescueHosts {
                RemoteRescueFailureView(failure: failure, profile: profile, hosts: rescueHosts,
                                        onAction: coordinator.cancelSheet)
            }
        })
    }

    @ViewBuilder
    private func sheetContent(_ sheet: DiagnosticSheet) -> some View {
        if let profile {
            switch sheet {
            case .check:
                ConnectionDiagnosticsView(profile: profile,
                    diagnosticSelection: coordinator.diagnosticSelection(for: profile, previous: failure.launchSelection),
                    speedTestStore: coordinator.metrics.store, speedTestContext: coordinator.speedTestContext) { result, routeID in
                        coordinator.applySpeedTestRecommendation(result, routeID: routeID, measuredProfile: profile)
                    }
            case .export:
                DiagnosticExportView(profile: profile, session: matchedSession?.reference,
                    logURL: failure.logFileURL, store: coordinator.metrics.store, snapshot: matchedSnapshot)
            }
        }
    }

    private func analyzeFailure() async {
        resolutionComplete = false
        matchedSession = nil
        matchedSnapshot = nil
        strongestFinding = nil
        guard let logURL = failure.logFileURL else {
            resolutionComplete = true
            return
        }
        let store = coordinator.metrics.store
        // The failed process can have delivered its final event before the background writer flushes the summary.
        await coordinator.metrics.waitForFinishedSessions()
        let matched = await store.session(matchingLog: logURL, for: failure.profileID)
        guard !Task.isCancelled else { return }
        matchedSession = matched
        if let matched, let current = coordinator.metrics.snapshot(for: failure.profileID),
           current.session.id == matched.reference.id {
            matchedSnapshot = current
        }
        resolutionComplete = true

        guard let profile, let matched, let endedAt = matched.summary?.endedAt ?? matchedSnapshot?.endedAt else { return }
        let range = endedAt.addingTimeInterval(-DiagnosticsThresholds.disconnectWindow)...endedAt
        let persisted = await store.records(for: matched.reference.id, in: range)
        let records = persisted.isEmpty ? matchedSnapshot?.recentRecords ?? [] : persisted
        let reason = matched.summary?.disconnectReason
            ?? MetricsDisconnectReason(outcome: SessionOutcome(code: failure.error.code, tag: failure.error.tag))
        let findings = await DiagnosticsAnalyzer.analyzeFailure(profile: profile, records: records,
            reason: reason, endedAt: endedAt, bandwidthLimitMbps: bandwidthLimit(for: matchedSnapshot))
        if !Task.isCancelled { strongestFinding = findings.first }
    }

    private func openMonitor() {
        let profileID = failure.profileID
        let destination = matchedSession.map { PerformanceDestination.session(profileID: profileID,
                                                                               sessionID: $0.reference.id) }
            ?? .history(profileID: profileID)
        openWindow(id: AppDelegate.performanceWindowID, value: destination)
    }
}

private func bandwidthLimit(for snapshot: SessionMetricsSnapshot?) -> Double? {
    guard let kbps = snapshot?.autoDetect?.bandwidthKbps, kbps.isFinite, kbps > 0 else { return nil }
    return kbps / 1_000
}
