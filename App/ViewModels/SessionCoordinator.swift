import AppKit
import Darwin
import Foundation
import SoleilCore
import Observation
import OSLog

enum SessionStatus: Equatable {
    /// ssh is logging in and setting up the port forward.
    case tunneling
    /// Process started, no event yet.
    case launching
    /// Engine reported `connecting`.
    case connecting
    /// Engine reported `connected`.
    case connected
    case reconnecting(attempt: Int, max: Int)
    case tunnelReconnecting(attempt: Int)
    case waitingToReconnect
    case selectingRoute
    case switchingQuality
    case checkingBeforeWake
    case waking(until: Date)
    /// Engine without Soleil events (e.g. Homebrew) that kept running past the grace period.
    case running

    var title: String {
        switch self {
        case .tunneling: return "正在建立 SSH 隧道"
        case .launching: return "正在启动"
        case .connecting: return "正在连接"
        case .connected: return "已连接"
        case let .reconnecting(attempt, max):
            return max > 0 ? "正在重新连接（第 \(attempt) 次，共 \(max) 次）" : "正在重新连接（第 \(attempt) 次）"
        case let .tunnelReconnecting(attempt): return "SSH 隧道重连中（第 \(attempt) 次）"
        case .waitingToReconnect: return "等待网络恢复"
        case .selectingRoute: return "正在选择路线"
        case .switchingQuality: return "正在切换画质"
        case .checkingBeforeWake: return "正在检测设备"
        case .waking: return "正在唤醒…"
        case .running: return "运行中"
        }
    }

    var isEstablished: Bool { self == .connected || self == .running }

    var hasConnected: Bool {
        if case .reconnecting = self { return true }
        return isEstablished
    }

    var canCancelBeforeSession: Bool {
        switch self {
        case .selectingRoute, .switchingQuality, .checkingBeforeWake, .waking, .waitingToReconnect: return true
        default: return false
        }
    }
}

struct WakePollRequest: Equatable {
    let id = UUID()
    let profileID: UUID
}

/// Context for the password sheet.
struct PasswordRequest: Identifiable, Equatable {
    let id = UUID()
    let profileID: UUID
    /// The remote desktop's password, or the SSH tunnel's.
    var kind: SecretKind = .rdp
    let certificateOverride: CertificatePolicy?
    var message: String?
    /// Initial state of the "remember" checkbox.
    var remember = true
    var mayRemember = true
    /// Passwords already collected for this launch (memory only).
    var rdp: Credential?
    var ssh: Credential?
    var selection: SessionRouteSelection?
}

/// A password collected for one launch and what to do with it afterwards.
struct Credential: Equatable {
    var secret: String
    var use: PasswordUse
}

/// Where a launch's password came from and what to do with it once the session connects.
enum PasswordUse: Equatable {
    /// Read from the Keychain for this device.
    case saved
    case typed(remember: Bool)
    /// Entered or borrowed for an opened RDP document. Its use stays in memory after a save.
    case document

    var isSaved: Bool { self == .saved }

    var remember: Bool {
        switch self {
        case .saved: return true
        case let .typed(remember): return remember
        case .document: return false
        }
    }
}

/// Context for the error sheet. Holds the password in memory only so "retry"
/// does not ask again; it is dropped when the sheet closes.
struct SessionFailure: Identifiable {
    let id = UUID()
    let profileID: UUID
    let profileName: String
    let error: SessionError
    let logTail: [String]
    let logFileURL: URL?
    let password: String?
    var passwordUse = PasswordUse.typed(remember: false)
    /// The SSH tunnel's password, kept like `password`.
    var sshPassword: String?
    var sshPasswordUse: PasswordUse?
    var reconnectDeadline: Date?
    var canConnectWithoutWake = false
    var offersLocalNetworkSettings = false
    var launchSelection: SessionRouteSelection?
    var documentClosed = false

    var rdpCredential: Credential? { password.map { Credential(secret: $0, use: passwordUse) } }
    var sshCredential: Credential? {
        sshPassword.map { Credential(secret: $0, use: sshPasswordUse ?? .typed(remember: false)) }
    }
}

enum ActiveSheet: Identifiable {
    case editor(ConnectionProfile, isNew: Bool)
    case password(PasswordRequest)
    case failure(SessionFailure)
    case sendText(profileID: UUID, sessionID: UUID)

    var id: String {
        switch self {
        case let .editor(profile, _): return "editor-\(profile.id)"
        case let .password(request): return "password-\(request.id)"
        case let .failure(failure): return "failure-\(failure.id)"
        case let .sendText(_, sessionID): return "send-text-\(sessionID)"
        }
    }
}

/// Launches sessions, tracks their state and turns their outcome into UI.
@Observable
@MainActor
final class SessionCoordinator {
    /// Without Soleil events we cannot tell when a session connects; after this
    /// long without exiting it is shown as running.
    static let noEventGracePeriod: Duration = .seconds(8)

    private struct LiveSession {
        let id = UUID()
        let session: any RDPSession
        let profile: ConnectionProfile
        let selection: SessionRouteSelection
        var status: SessionStatus
        var userRequestedStop = false
        var windowActivation = ReconnectPolicy.WindowActivation()
        var announcesRouteSwitch = false
        var control: EngineControlServer?
        var usesPowerQuality = false
        /// Opened as RemoteApp windows instead of a desktop.
        var remoteApp: RemoteApp?
        /// Opened in crop mode (`MacAppSessions`) instead of a desktop.
        var crop: CropLaunch?
    }

    private struct QualityRestart {
        let previousSessionID: UUID
        let window: EngineStats?
    }

    /// The SSH tunnel of a connection, from `ssh` start until its session ends.
    private struct LiveTunnel {
        let tunnel: SSHTunnel
        let responder: AskpassResponder?
        let revision: SSHTunnelReuseRevision?
    }

    /// What `launch` prepared for the engine; started once the tunnel (if any) is up.
    private struct PreparedLaunch {
        let executableURL: URL
        let usesSessionBundle: Bool
        let request: SessionLaunchRequest
        let environment: [String: String]
        let control: EngineControlServer?
        let announcesRouteSwitch: Bool
        let usesPowerQuality: Bool
        let resolvedAddress: String?
        let automaticallyReopened: Bool
    }

    private(set) var statuses: [UUID: SessionStatus] = [:]
    private(set) var statusStartedAt: [UUID: Date] = [:]
    /// Steps and timing of each connection attempt (`ConnectionProgress`).
    let attempts = ConnectionAttempts()
    private(set) var wakePollRequest: WakePollRequest?
    private(set) var manualWakeNotices: [UUID: String] = [:]
    var activeSheet: ActiveSheet? {
        didSet {
            if activeSheet == nil {
                showNextQueuedFailure()
                resumeFileConnections()
            }
        }
    }

    private var sessions: [UUID: LiveSession] = [:]
    private var tunnels: [UUID: LiveTunnel] = [:]
    private var tunnelRecoveryTasks: [UUID: Task<Void, Never>] = [:]
    private var terminalTunnelFailures: [UUID: SSHTunnelFailure] = [:]
    private var reopenTasks: [UUID: Task<Void, Never>] = [:]
    private var wakeTasks: [UUID: Task<Void, Never>] = [:]
    private var routeTasks: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var connectionTimings: [UUID: ConnectionTimingCapture] = [:]
    @ObservationIgnored private let warmTunnels = SSHTunnelWarmPool()
    @ObservationIgnored private var stoppingTunnelsForQuit = false
    private var queuedFailures: [SessionFailure] = []
    private let library: DeviceListViewModel
    private let resolveEngine: @MainActor () -> Result<URL, EngineLocatorError>
    private let savedPasswords: SavedPasswords
    /// Asks for Touch ID before a saved password is read, when that is on.
    private let passwordUnlock: PasswordUnlock
    private let preparingSavedPasswords: @MainActor () -> Task<Void, Never>?
    private let networkAvailability = NetworkAvailability()
    let metrics = SessionMetricsCoordinator()
    private let powerQuality = PowerQualityMonitor()
    private let bitmapCache = BitmapCache()
    private var qualityRestarts: [UUID: QualityRestart] = [:]
    private var invalidatedBitmapCaches: Set<UUID> = []
    /// The program a connection opens instead of the desktop; kept for its retries.
    @ObservationIgnored var remoteAppLaunches: [UUID: RemoteApp] = [:]
    @ObservationIgnored private var remoteAppScanLaunchIDs: [UUID: UUID] = [:]
    @ObservationIgnored private var remoteAppScanFailures: [UUID: SessionFailure] = [:]
    @ObservationIgnored var remoteAppDock: RemoteAppDock?
    var remoteAppWindows: [UUID: RemoteAppWindows] = [:]
    @ObservationIgnored var remoteAppLaunchChecks: [UUID: [UUID: Task<Void, Never>]] = [:]
    /// Windows already on screen when a program was asked to start (device, program).
    @ObservationIgnored var remoteAppLaunchBaselines: [UUID: [UUID: Set<UInt32>]] = [:]
    var remoteAppNotices: [UUID: RemoteApp] = [:]
    /// Crop mode for the next launch of the device (`connect(_:crop:)`).
    @ObservationIgnored var cropLaunches: [UUID: CropLaunch] = [:]
    /// A crop window got the focus (device, remote window id).
    @ObservationIgnored var cropFocus: ((UUID, UInt32) -> Void)?
    /// §4: pastes of remote clipboard files into Mac apps (`ClipPasteNotice`); the second is
    /// called when a session's engine has ended.
    /// Keyed by the engine instance (`LiveSession.id`), not the device: a replacement engine
    /// numbers its pastes from 1 again.
    @ObservationIgnored var onClipTransfer: ((UUID, String, ClipTransfer) -> Void)?
    @ObservationIgnored var onClipTransfersEnded: ((UUID) -> Void)?
    /// A crop-mode session connected (also after a retry or a recovery).
    @ObservationIgnored var cropConnected: ((UUID) -> Void)?
    /// Windows refused the first program; shown when the session ends.
    @ObservationIgnored var remoteAppLaunchFailures: [UUID: Int] = [:]
    /// "管理远程程序…" opens the editor on its "远程程序" page.
    @ObservationIgnored var editorShowsRemoteApps = false

    @ObservationIgnored weak var reachability: ReachabilityMonitor?
    @ObservationIgnored var onSessionDrop: ((ConnectionProfile, [URL]) -> Void)?
    @ObservationIgnored var onControlHotkey: ((UUID, EngineHotkey) -> Void)?
    /// MCP sharing: the live session of this device reconnected, restarted or ended.
    @ObservationIgnored var onLiveSessionChanged: ((UUID) -> Void)?
    /// MCP control: the user's own input in a session that AI may operate.
    @ObservationIgnored var onAIUserInput: ((UUID) -> Void)?
    @ObservationIgnored var openPerformanceMonitor: ((UUID) -> Void)?
    @ObservationIgnored var openDeviceWindow: (() -> Void)?
    @ObservationIgnored var openSettings: (() -> Void)?
    @ObservationIgnored var onStatusChange: ((UUID, SessionStatus?) -> Void)?
    @ObservationIgnored private let windowMemory = SessionWindowMemory()
    @ObservationIgnored var openSessionFileWindow: ((UUID) -> Void)?
    @ObservationIgnored private var pendingFileConnections: [(UUID, RemoteApp?)] = []
    @ObservationIgnored private var fileLaunchInProgress: UUID?
    @ObservationIgnored private var fileCredentialRoutes: [UUID: SessionRouteSelection] = [:]
    @ObservationIgnored private var documentOrigins: Set<UUID> = []
    @ObservationIgnored private var deferredPasswords: [PasswordRequest] = []
    @ObservationIgnored private var queuedFilePrograms = RDPFileProgramQueue()
    @ObservationIgnored private var fileProgramTasks: [UUID: Task<Void, Never>] = [:]


    init(library: DeviceListViewModel,
         savedPasswords: SavedPasswords = SavedPasswords(),
         passwordUnlock: PasswordUnlock = .disabled(),
         preparingSavedPasswords: @escaping @MainActor () -> Task<Void, Never>? = { nil },
         resolveEngine: @escaping @MainActor () -> Result<URL, EngineLocatorError> = AppSettings.resolveEngine) {
        self.library = library
        self.savedPasswords = savedPasswords
        self.passwordUnlock = passwordUnlock
        self.preparingSavedPasswords = preparingSavedPasswords
        self.resolveEngine = resolveEngine
    }

    var hasRunningSessions: Bool { runningSessionCount > 0 }
    var runningSessionCount: Int {
        Set(sessions.keys).union(tunnels.keys).union(reopenTasks.keys).union(wakeTasks.keys)
            .union(routeTasks.keys).union(documentOrigins).count
    }

    func status(of profileID: UUID) -> SessionStatus? {
        qualityRestarts[profileID] == nil ? statuses[profileID] : .switchingQuality
    }

    func activeRoute(for profileID: UUID) -> Route? { sessions[profileID]?.selection.route }
    func activeLaunchProfile(for profileID: UUID) -> ConnectionProfile? { sessions[profileID]?.profile }

    func selectedQualityPreset(for profileID: UUID) -> QualityPreset {
        guard let live = sessions[profileID] else { return .balanced }
        return live.selection.refreshed(in: library.profile(id: profileID))?.actual.qualityPreset
            ?? live.profile.qualityPreset
    }

    func canChangeQuality(for profileID: UUID) -> Bool {
        guard !isDocumentSession(profileID), let live = sessions[profileID], live.status.hasConnected,
              !live.userRequestedStop, qualityRestarts[profileID] == nil, !library.isReadOnly else { return false }
        return sameEndpoint(as: live.selection)
    }

    func usesPowerQuality(for profileID: UUID) -> Bool {
        sessions[profileID]?.usesPowerQuality == true
    }

    func powerQualityReconnectNotice(for profileID: UUID) -> String? {
        guard canChangeQuality(for: profileID), powerQuality.isActive != usesPowerQuality(for: profileID) else {
            return nil
        }
        return powerQuality.isActive ? "电源状态已变化，可使用省电画质" : "可以恢复之前选择的画质"
    }

    func setQualityPreset(_ preset: QualityPreset, for profileID: UUID) {
        guard canChangeQuality(for: profileID), let live = sessions[profileID],
              let current = live.selection.refreshed(in: library.profile(id: profileID)) else { return }
        let chosenPreset = current.actual.qualityPreset
        if chosenPreset != preset {
            var profile = current.original
            if let route = current.route, let index = profile.routes.firstIndex(where: { $0.id == route.id }) {
                profile.routes[index].qualityPreset = preset
            } else {
                profile.qualityPreset = preset
            }
            library.update(profile)
        }
        powerQuality.refresh()
        if (chosenPreset != preset || live.profile.qualityPreset != preset)
            && !(live.usesPowerQuality && powerQuality.isActive) {
            beginQualityRestart(profileID, live: live)
        }
    }

    func reconnectForPowerQuality(_ profileID: UUID) {
        powerQuality.refresh()
        guard powerQualityReconnectNotice(for: profileID) != nil, let live = sessions[profileID] else { return }
        beginQualityRestart(profileID, live: live)
    }

    private func beginQualityRestart(_ profileID: UUID, live: LiveSession) {
        let window = metrics.snapshot(for: profileID)?.engineStats
        qualityRestarts[profileID] = QualityRestart(previousSessionID: live.id, window: window)
        stopSession(profileID)
    }

    func activeBitmapCacheIDs() -> Set<UUID> {
        Set(sessions.values.filter { $0.profile.experience.persistBitmapCache }.map { $0.profile.id })
    }

    func clearBitmapCaches() throws -> Bool {
        let active = activeBitmapCacheIDs()
        invalidatedBitmapCaches.formUnion(active)
        try bitmapCache.clear(keeping: active)
        return !active.isEmpty
    }

    private func removeBitmapCache(for profileID: UUID) {
        do {
            try bitmapCache.remove(for: profileID)
        } catch {
            library.storageMessage = "移除图像缓存失败。"
        }
    }

    private func invalidateBitmapCache(for profileID: UUID) {
        if sessions[profileID]?.profile.experience.persistBitmapCache == true {
            invalidatedBitmapCaches.insert(profileID)
        } else {
            removeBitmapCache(for: profileID)
        }
    }

    var activeProfiles: [ConnectionProfile] {
        library.profiles.filter { sessions[$0.id] != nil } + activeFileProfiles
    }

    var activeFileProfiles: [ConnectionProfile] {
        library.fileSessions.values.filter { sessions[$0.id] != nil }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    var sidebarSessionProfiles: [ConnectionProfile] {
        library.profiles(in: .all, matching: "").filter { status(of: $0.id) != nil } + activeFileProfiles
    }

    func hasEstablishedEngine(for profileID: UUID) -> Bool {
        guard let live = sessions[profileID], !live.userRequestedStop else { return false }
        return live.status.hasConnected
    }

    func profileID(forEngineProcess pid: pid_t) -> UUID? {
        sessions.first { $0.value.session.processIdentifier == pid }?.key
    }

    func canControl(_ profileID: UUID) -> Bool {
        guard let live = sessions[profileID] else { return false }
        return live.control?.isConnected == true && live.status.isEstablished && !live.userRequestedStop
    }

    func showSendText(_ profileID: UUID) {
        guard canControl(profileID), let live = sessions[profileID] else { return }
        NSApp.activate()
        openDeviceWindow?()
        activeSheet = .sendText(profileID: profileID, sessionID: live.id)
    }

    func submitRemoteText(_ text: String, for profileID: UUID, sessionID: UUID) {
        guard case let .sendText(currentProfile, currentSession) = activeSheet,
              currentProfile == profileID, currentSession == sessionID,
              sessions[profileID]?.id == sessionID else { return }
        activeSheet = nil
        runControl(.typeText(text), for: profileID, timeout: .seconds(40))
    }

    func runControl(_ command: EngineControlCommand, for profileID: UUID, timeout: Duration = .seconds(5)) {
        guard canControl(profileID), let control = sessions[profileID]?.control else { return }
        Task { [weak self] in
            do {
                try await control.send(command, timeout: timeout)
            } catch {
                self?.library.storageMessage = error.localizedDescription
            }
        }
    }

    /// Stops a paste of remote clipboard files of the engine instance `engineID`. A paste that
    /// ended meanwhile, or whose engine is gone, is no error; another engine's job is never hit.
    func cancelClipTransfer(_ job: UInt32, engine engineID: UUID) {
        guard let control = sessions.values.first(where: { $0.id == engineID })?.control else { return }
        Task { try? await control.send(.cancelClipTransfer(job: job), timeout: .seconds(5)) }
    }

    /// MCP: a desktop session that may be shared with AI clients, as it is now.
    struct AIShareTarget: Equatable {
        let liveID: UUID
        let name: String
        let system: String
    }

    func aiShareTarget(_ profileID: UUID) -> AIShareTarget? {
        guard canControl(profileID), let live = sessions[profileID], live.remoteApp == nil, live.crop == nil,
              live.status == .connected else { return nil }
        return AIShareTarget(liveID: live.id, name: live.profile.name,
                             system: live.profile.remoteSystem?.rawValue ?? "unknown")
    }

    /// MCP: the session's frame as BMP plus what it is. Never touches the pasteboard or Finder;
    /// the file lives in the session's private control folder only while it is read.
    func captureForAI(_ profileID: UUID, liveID: UUID) async throws -> (bmp: Data, capture: EngineCapture) {
        guard let live = sessions[profileID], live.id == liveID, aiShareTarget(profileID) != nil,
              let control = live.control else { throw EngineControlError.disconnected }
        let file = control.directory.appendingPathComponent("ai-\(UUID().uuidString).bmp")
        defer { try? FileManager.default.removeItem(at: file) }
        let reply = try await control.request(.capture(path: file.path), timeout: .seconds(8))
        guard let capture = reply.capture else { throw EngineControlError.invalidReply }
        let bmp = try await Task.detached { try Data(contentsOf: file) }.value
        guard sessions[profileID]?.id == liveID else { throw EngineControlError.disconnected }
        return (bmp, capture)
    }

    /// MCP control commands. `ai-revoke` goes out whenever the engine's control channel is up
    /// (also while reconnecting), the others only to the shareable live session.
    @discardableResult
    func sendAIControl(_ command: EngineControlCommand, for profileID: UUID,
                       timeout: Duration = .seconds(5)) async throws -> EngineControlReply {
        guard let control = sessions[profileID]?.control else { throw EngineControlError.disconnected }
        if command != .aiRevoke, aiShareTarget(profileID) == nil { throw EngineControlError.disconnected }
        return try await control.request(command, timeout: timeout)
    }

    func captureSession(_ profileID: UUID) {
        guard canControl(profileID), let control = sessions[profileID]?.control else { return }
        let temporary = control.directory.appendingPathComponent("\(UUID().uuidString).png")
        Task { [weak self] in
            defer { try? FileManager.default.removeItem(at: temporary) }
            do {
                try await control.send(.screenshot(path: temporary.path))
                guard let capture = NSBitmapImageRep(data: try Data(contentsOf: temporary)),
                      let png = capture.representation(using: .png, properties: [:]) else {
                    throw EngineControlError.invalidReply
                }
                try self?.saveScreenshot(png)
            } catch {
                self?.library.storageMessage = error.localizedDescription
            }
        }
    }

    private func saveScreenshot(_ png: Data) throws {
        switch AppSettings.screenshotDestination {
        case .clipboard:
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setData(png, forType: .png)
        case .desktop:
            let directory = try FileManager.default.url(for: .desktopDirectory, in: .userDomainMask,
                                                       appropriateFor: nil, create: false)
            let formatter = DateFormatter()
            formatter.dateFormat = "yyyyMMdd-HHmmss"
            let name = "Soleil-\(formatter.string(from: Date())).png"
            let file = TransferPlan.freeLocalURL(in: directory, name: name)
            try png.write(to: file, options: .withoutOverwriting)
            NSWorkspace.shared.activateFileViewerSelecting([file])
        }
    }

    /// The ControlMaster socket of the connection's tunnel once it is up, so
    /// the file browser can use the session's SSH login instead of logging in again.
    func sharedSSHControlPath(for profileID: UUID) -> String? {
        guard let live = tunnels[profileID], live.tunnel.isRunning, statuses[profileID] != .tunneling,
              tunnelRecoveryTasks[profileID] == nil,
              let session = sessions[profileID], sameEndpoint(as: session.selection),
              let path = live.tunnel.controlPath, FileManager.default.fileExists(atPath: path) else { return nil }
        return path
    }

    // MARK: Route diagnostics and speed tests

    func diagnosticSelection(for profile: ConnectionProfile, previous: SessionRouteSelection? = nil)
        -> SessionRouteSelection? {
        previous?.refreshed(in: profile) ?? sessions[profile.id]?.selection.refreshed(in: profile)
            ?? SessionRouteSelection.preview(for: profile)
    }

    /// The speed-test profile is already resolved. Both the route ID and its actual endpoint must match.
    func speedTestContext(_ profile: ConnectionProfile, _ route: Route?) -> SpeedTestContext {
        guard let live = sessions[profile.id], live.status.isEstablished, !live.userRequestedStop,
              live.selection.route?.id == route?.id, sameEndpoint(as: live.selection),
              SavedPasswords.binding(for: live.profile) == SavedPasswords.binding(for: profile),
              live.profile.tunnel == profile.tunnel, live.profile.security == profile.security else {
            return SpeedTestContext()
        }
        let snapshot = metrics.snapshot(for: profile.id)
        let autoDetect = snapshot?.endedAt == nil && snapshot?.session.routeID == route?.id
            ? snapshot?.autoDetect : nil
        let controlPath = profile.tunnel.enabled ? sharedSSHControlPath(for: profile.id) : nil
        return SpeedTestContext(controlPath: controlPath, autoDetect: autoDetect)
    }

    func applySpeedTestRecommendation(_ recommendation: QualityRecommendation, routeID: UUID?,
                                      measuredProfile saved: ConnectionProfile) {
        guard !library.isReadOnly, var current = library.profile(id: saved.id) else {
            library.storageMessage = "无法修改这条连接的画质。"
            return
        }
        let matches: Bool
        if let routeID {
            if let measuredRoute = saved.routes.first(where: { $0.id == routeID && $0.enabled }),
               let currentRoute = current.routes.first(where: { $0.id == routeID && $0.enabled }) {
                matches = SessionRouteSelection(original: saved, route: measuredRoute)
                    .sameEndpoint(as: SessionRouteSelection(original: current, route: currentRoute))
            } else {
                matches = false
            }
        } else {
            matches = SessionRouteSelection(original: saved)
                .sameEndpoint(as: SessionRouteSelection(original: current))
                && saved.routes.count == current.routes.count
                && saved.routes.allSatisfy { earlier in
                    guard let latest = current.routes.first(where: { $0.id == earlier.id && $0.enabled == earlier.enabled })
                    else { return false }
                    return SessionRouteSelection(original: saved, route: earlier)
                        .sameEndpoint(as: SessionRouteSelection(original: current, route: latest))
                }
        }
        guard matches, recommendation.apply(to: &current, routeID: routeID) else {
            library.storageMessage = "连接路线已变更。请重新测速后应用推荐画质。"
            return
        }
        library.update(current)
    }

    func prewarmSSH(for profileID: UUID, hovered: Bool? = nil) {
        if hovered == false {
            warmTunnels.cancelDelay(for: profileID)
            return
        }
        guard !stoppingTunnelsForQuit, statuses[profileID] == nil,
              let profile = library.profile(id: profileID), profile.validationIssues().isEmpty,
              let selection = SessionRouteSelection.preview(for: profile) else { return }
        warmTunnels.request(selection, delay: hovered == true ? .seconds(1) : .zero) { [weak self] in
            guard let self, self.statuses[profileID] == nil else { return false }
            return self.sameEndpoint(as: selection)
        }
    }

    func closeIdleSSHTunnelsForQuit() {
        stoppingTunnelsForQuit = true
        warmTunnels.stopAll()
    }

    // MARK: Sheets

    func newConnection() {
        var profile = ConnectionProfile()
        NewDeviceDefaults.apply(to: &profile)
        activeSheet = .editor(profile, isNew: true)
    }

    /// Saved and temporary devices, for the settings' saved password list.
    var libraryProfiles: [ConnectionProfile] { library.profiles }

    /// Saves a change to a device's programs made outside the editor. Nothing is
    /// saved while the library is read-only or that device's editor is open (saving the editor
    /// would drop the change), or when `change` returns false.
    func updateRemoteApps(of profileID: UUID, _ change: (inout [RemoteApp]) -> Bool) -> Bool {
        guard !library.isReadOnly, var profile = library.profile(id: profileID) else { return false }
        if case let .editor(editing, _) = activeSheet, editing.id == profileID { return false }
        guard change(&profile.remoteApps) else { return false }
        library.update(profile)
        return true
    }

    /// The editor for a new device, filled in from a nearby device or the SSH configuration.
    func newConnection(prefilled draft: ConnectionProfile) {
        var draft = draft
        NewDeviceDefaults.apply(to: &draft)
        activeSheet = .editor(draft, isNew: true)
    }

    func edit(_ profileID: UUID) {
        editorShowsRemoteApps = false
        guard let profile = library.profile(id: profileID) else { return }
        cancelReopen(profileID)
        cancelWake(profileID)
        cancelRouteSelection(profileID)
        activeSheet = .editor(profile, isNew: false)
    }

    func saveEditor(_ profile: ConnectionProfile, isNew: Bool) {
        var profile = profile
        // Rows left completely empty in the editor.
        profile.remoteApps.removeAll { $0.trimmed.name.isEmpty && $0.trimmed.program.isEmpty }
        if isNew {
            library.add(profile)
        } else {
            if let previous = library.profile(id: profile.id) {
                savedPasswords.reconcileRDPBinding(from: previous, to: profile)
                let currentRoutes = SessionRouteSelection.choices(for: profile)
                if SessionRouteSelection.choices(for: previous).contains(where: { before in
                    !currentRoutes.contains(where: before.sameEndpoint(as:))
                }) {
                    invalidateBitmapCache(for: profile.id)
                }
            }
            library.update(profile)
            warmTunnels.invalidateIfChanged(profile)
        }
        activeSheet = nil
    }

    // MARK: Saved passwords

    /// What the stored password of this connection is valid for (`user@host:port`),
    /// or nil if none is stored. Does not read the secret.
    func savedPasswordBinding(for profileID: UUID, kind: SecretKind = .rdp) -> String? {
        guard let profile = library.profile(id: profileID) else { return nil }
        if kind == .rdp { return savedPasswords.storedRDPBinding(for: profile) }
        guard savedPasswords.hasPassword(for: profile, kind: kind) else { return nil }
        return SavedPasswords.binding(for: profile, kind: kind)
    }

    func forgetPassword(for profileID: UUID, kind: SecretKind = .rdp) {
        savedPasswords.remove(for: profileID, kind: kind)
    }

    /// Deletes the connection together with its saved passwords.
    func deleteProfile(_ profileID: UUID) {
        cancelReopen(profileID)
        cancelWake(profileID)
        cancelRouteSelection(profileID)
        library.delete(id: profileID)
        warmTunnels.stop(profileID)
        savedPasswords.removeAll(for: profileID)
        invalidateBitmapCache(for: profileID)
    }

    // MARK: Connecting

    /// Double-click / Enter / "连接". Brings an existing session to the front instead of opening a second one.
    func connect(_ profileID: UUID, remoteApp: RemoteApp? = nil) {
        if !hasActivity(for: profileID) {
            remoteAppLaunches[profileID] = remoteApp
            cropLaunches[profileID] = nil
            remoteAppScanLaunchIDs[profileID] = nil
        }
        start(profileID, rdp: nil, ssh: nil, certificateOverride: nil)
    }

    func connectForRemoteAppScan(_ profileID: UUID) -> UUID? {
        guard !hasActivity(for: profileID), library.profile(id: profileID) != nil else { return nil }
        let app = RemoteAppScan.launcher(guardSession: true)
        remoteAppLaunches[profileID] = app
        cropLaunches[profileID] = nil
        remoteAppScanLaunchIDs[profileID] = app.id
        remoteAppScanFailures[profileID] = nil
        start(profileID, rdp: nil, ssh: nil, certificateOverride: nil)
        return app.id
    }

    func finishRemoteAppScan(_ profileID: UUID, launchID: UUID) {
        guard remoteAppScanLaunchIDs[profileID] == launchID else { return }
        remoteAppScanLaunchIDs[profileID] = nil
        remoteAppScanFailures[profileID] = nil
        if remoteAppLaunches[profileID]?.id == launchID { remoteAppLaunches[profileID] = nil }
        if case let .password(request) = activeSheet, request.profileID == profileID { activeSheet = nil }
    }

    func takeRemoteAppScanFailure(_ profileID: UUID) -> SessionFailure? {
        remoteAppScanFailures.removeValue(forKey: profileID)
    }

    /// Opens the device in crop mode: no desktop window, only the windows `MacAppSessions`
    /// names through `crop-windows`.
    func connect(_ profileID: UUID, crop: CropLaunch) {
        if !hasActivity(for: profileID) {
            remoteAppLaunches[profileID] = nil
            cropLaunches[profileID] = crop
            remoteAppScanLaunchIDs[profileID] = nil
        }
        start(profileID, rdp: nil, ssh: nil, certificateOverride: nil)
    }

    /// The control channel and layout of an established crop-mode session.
    func cropSession(for profileID: UUID) -> (control: EngineControlServer, launch: CropLaunch)? {
        guard canControl(profileID), let live = sessions[profileID], let crop = live.crop,
              let control = live.control else { return nil }
        return (control, crop)
    }

    /// The running session of the device is in crop mode (established or not).
    func isCropSession(_ profileID: UUID) -> Bool { sessions[profileID]?.crop != nil }

    /// `control` still belongs to the device's crop session, also while it reconnects.
    func isCropSession(_ profileID: UUID, control: EngineControlServer) -> Bool {
        guard let live = sessions[profileID], live.crop != nil, !live.userRequestedStop else { return false }
        return live.control === control
    }

    /// A session, its tunnel, or a wait, route choice or wake before one.
    func hasActivity(for profileID: UUID) -> Bool {
        sessions[profileID] != nil || tunnels[profileID] != nil || reopenTasks[profileID] != nil
            || wakeTasks[profileID] != nil || routeTasks[profileID] != nil
    }

    /// The RemoteApp program the running session opened, if it is one.
    func remoteApp(of profileID: UUID) -> RemoteApp? { sessions[profileID]?.remoteApp }

    /// The control channel of an established RemoteApp session.
    func remoteAppControl(for profileID: UUID) -> EngineControlServer? {
        guard canControl(profileID), sessions[profileID]?.remoteApp != nil else { return nil }
        return sessions[profileID]?.control
    }

    func submitPassword(_ password: String, remember: Bool, for request: PasswordRequest) {
        guard case let .password(active) = activeSheet, active.id == request.id else { return }
        activeSheet = nil
        guard let selection = request.selection, sameEndpoint(as: selection) else {
            start(request.profileID, rdp: nil, ssh: nil, certificateOverride: nil)
            return
        }
        let typed = Credential(secret: password, use: request.mayRemember ? .typed(remember: remember) : .document)
        switch request.kind {
        case .ssh:
            collectCredentials(selection, rdp: request.rdp, ssh: typed, certificateOverride: request.certificateOverride)
        case .rdp:
            collectCredentials(selection, rdp: typed, ssh: request.ssh, certificateOverride: request.certificateOverride)
        }
    }

    func cancelSheet() {
        if case let .password(request) = activeSheet, isDocumentSession(request.profileID) {
            endDocumentSession(request.profileID)
        }
        if case let .failure(failure) = activeSheet, failure.reconnectDeadline != nil {
            cancelReopen(failure.profileID)
        }
        activeSheet = nil
    }

    /// The error sheet's main button.
    func recover(from failure: SessionFailure) {
        activeSheet = nil
        let (rdp, ssh) = reusableCredentials(from: failure)
        let selection = failure.launchSelection.flatMap { sameEndpoint(as: $0) ? $0 : nil }
        switch failure.error.action {
        case .retry:
            start(failure.profileID, rdp: rdp, ssh: ssh, certificateOverride: nil, previous: selection)
        case .reenterPassword:
            guard let selection else {
                start(failure.profileID, rdp: nil, ssh: nil, certificateOverride: nil)
                return
            }
            let message = failure.passwordUse.isSaved
                ? "钥匙串中保存的密码未通过验证，已将其删除。请重新输入。"
                : "上次使用的密码未通过验证，请重新输入。"
            activeSheet = .password(PasswordRequest(profileID: failure.profileID, certificateOverride: nil,
                                                    message: message, remember: failure.passwordUse.remember,
                                                    ssh: ssh, selection: selection))
        case .reenterSSHPassword:
            guard let selection else {
                start(failure.profileID, rdp: nil, ssh: nil, certificateOverride: nil)
                return
            }
            let message = failure.sshPasswordUse?.isSaved == true
                ? "钥匙串中保存的 SSH 密码未通过验证，已将其删除。请重新输入。"
                : "SSH 服务器没有接受这个密码，请重新输入。"
            activeSheet = .password(PasswordRequest(profileID: failure.profileID, kind: .ssh, certificateOverride: nil,
                                                    message: message,
                                                    remember: failure.sshPasswordUse?.remember ?? true,
                                                    rdp: rdp, selection: selection))
        case .editConnection:
            edit(failure.profileID)
        case .certificatePrompt:
            start(failure.profileID, rdp: rdp, ssh: ssh, certificateOverride: selection == nil ? nil : .prompt,
                  previous: selection)
        }
    }

    /// The user confirmed a changed certificate or SSH host key and the old record is gone;
    /// connects once more with the device's own settings.
    func retryAfterIdentityChange(_ failure: SessionFailure) {
        activeSheet = nil
        let (rdp, ssh) = reusableCredentials(from: failure)
        let selection = failure.launchSelection.flatMap { sameEndpoint(as: $0) ? $0 : nil }
        start(failure.profileID, rdp: rdp, ssh: ssh, certificateOverride: nil, previous: selection)
    }

    func engineProcessID(for profileID: UUID) -> pid_t? {
        sessions[profileID]?.session.processIdentifier
    }

    func bringToFront(_ profileID: UUID) {
        guard let pid = sessions[profileID]?.session.processIdentifier,
              let app = NSRunningApplication(processIdentifier: pid) else { return }
        NSApp.yieldActivation(to: app)
        app.activate(from: .current, options: [])
    }

    func disconnect(_ profileID: UUID) {
        cancelFilePrograms(for: profileID)
        warmTunnels.stop(profileID)
        connectionTimings[profileID] = nil
        qualityRestarts[profileID] = nil
        stopSession(profileID)
        if isDocumentSession(profileID), sessions[profileID] == nil {
            endDocumentSession(profileID)
            if case let .password(request) = activeSheet, request.profileID == profileID { activeSheet = nil }
        }
    }

    private func stopSession(_ profileID: UUID) {
        cancelReopen(profileID)
        cancelWake(profileID)
        cancelRouteSelection(profileID)
        tunnelRecoveryTasks.removeValue(forKey: profileID)?.cancel()
        if let live = sessions[profileID] {
            sessions[profileID]?.userRequestedStop = true
            if let control = live.control, control.isConnected {
                Task { try? await control.send(.disconnect, timeout: .seconds(3)) }
                Task { [weak self] in
                    try? await Task.sleep(for: .seconds(3))
                    if self?.sessions[profileID]?.session === live.session { live.session.terminate() }
                }
            } else {
                live.session.terminate()
            }
        } else {
            // Still setting up the tunnel.
            stopTunnel(profileID)
        }
    }

    func disconnectAllForQuit() async {
        discardPendingFileConnections()
        closeIdleSSHTunnelsForQuit()
        let active = Set(sessions.keys).union(tunnels.keys).union(reopenTasks.keys).union(wakeTasks.keys).union(routeTasks.keys)
        for id in active { disconnect(id) }
        await waitForSessionExit(until: ContinuousClock.now + .seconds(6))
        if hasRunningSessions {
            for id in Array(tunnels.keys) { stopTunnel(id) }
            for live in sessions.values { live.session.forceTerminate() }
            await waitForSessionExit(until: ContinuousClock.now + .seconds(3))
            for (id, live) in sessions {
                live.control?.stop()
                metrics.finish(for: id, outcome: SessionOutcome(code: Int(SIGKILL), terminatedBySignal: true,
                               terminatedByUser: true, didConnect: live.status.hasConnected), drainDiagnostics: false)
            }
        }
        await metrics.waitForFinishedSessions()
    }

    private func waitForSessionExit(until deadline: ContinuousClock.Instant) async {
        while hasRunningSessions && ContinuousClock.now < deadline {
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
        }
    }

    // MARK: Launching

    /// Checks the configuration and selects a route before requesting any credentials.
    /// Starts the SSH tool tunnels a device's routes use; the task ends when they are up or gave up.
    var startToolTunnels: ((ConnectionProfile) -> Task<Void, Never>?)?
    private var toolTunnelsChecked: Set<UUID> = []

    private func start(_ profileID: UUID, rdp: Credential?, ssh: Credential?, certificateOverride: CertificatePolicy?,
                       skipWake: Bool = false, previous: SessionRouteSelection? = nil) {
        if reopenTasks[profileID] != nil || wakeTasks[profileID] != nil || routeTasks[profileID] != nil { return }
        if sessions[profileID] != nil || tunnels[profileID] != nil {
            bringToFront(profileID)
            return
        }
        guard let profile = library.profile(id: profileID) else { return }
        if let issue = profile.validationIssues().first {
            presentFailure(SessionFailure(
                profileID: profileID, profileName: profile.name,
                error: SessionError(code: -1, tag: nil, title: "连接配置不完整", detail: issue.message,
                                    action: .editConnection),
                logTail: [], logFileURL: nil, password: nil))
            return
        }
        // SSH tool tunnels the routes ride on come up first.
        if !toolTunnelsChecked.contains(profileID), let waiting = startToolTunnels?(profile) {
            reportStatus(.selectingRoute, for: profileID)
            routeTasks[profileID] = Task { [weak self] in
                await waiting.value
                guard let self, !Task.isCancelled else { return }
                self.routeTasks[profileID] = nil
                self.reportStatus(nil, for: profileID)
                self.toolTunnelsChecked.insert(profileID)
                self.start(profileID, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride,
                           skipWake: skipWake, previous: previous)
            }
            return
        }
        toolTunnelsChecked.remove(profileID)
        clearManualWake(profileID)
        connectionTimings[profileID] = ConnectionTimingCapture()
        passwordUnlock.beginAttempt(profileID)
        if let previous, sameEndpoint(as: previous) {
            connect(using: previous, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride, skipWake: skipWake)
            return
        }
        if profile.routes.isEmpty || profile.preferredRouteID != nil {
            if let selection = SessionRouteSelection.preview(for: profile) {
                connect(using: selection, rdp: nil, ssh: nil, certificateOverride: nil, skipWake: skipWake)
            }
            return
        }

        connectionTimings[profileID]?.begin(.route)
        reportStatus(.selectingRoute, for: profileID)
        routeTasks[profileID] = Task { [weak self] in
            let result = await RouteResolver.resolve(profile)
            guard let self, !Task.isCancelled else { return }
            self.routeTasks[profileID] = nil
            self.connectionTimings[profileID]?.end(.route)
            self.reportStatus(nil, for: profileID)
            switch result {
            case .selected(let selection):
                if let current = selection.refreshed(in: self.library.profile(id: profileID)) {
                    self.connect(using: current, rdp: nil, ssh: nil, certificateOverride: nil, skipWake: skipWake)
                }
            case .noReachableRoute:
                if !skipWake, profile.wake.wakeBeforeConnect,
                   let fallback = SessionRouteSelection.choices(for: profile).first(where: {
                       ReachabilityTarget.forProfile($0.actual).tcpEndpoint != nil
                   }), let current = fallback.refreshed(in: self.library.profile(id: profileID)) {
                    self.connect(using: current, rdp: nil, ssh: nil, certificateOverride: nil, skipWake: false)
                } else {
                    self.presentFailure(self.localFailure(profile, title: "没有可达的路线",
                        detail: "已检测启用的路线。请核对主机和端口，或在连接设置里指定一条路线。",
                        action: .retry, rdp: nil, ssh: nil, use: .typed(remember: false)))
                }
            case .localNetworkDenied:
                var failure = self.localFailure(profile, title: "没有本地网络权限",
                    detail: "请在系统设置允许 Soleil 访问本地网络。", action: .retry, rdp: nil, ssh: nil,
                    use: .typed(remember: false))
                failure.offersLocalNetworkSettings = true
                self.presentFailure(failure)
            case .cancelled: break
            }
        }
    }

    private func connect(using selection: SessionRouteSelection, rdp: Credential?, ssh: Credential?,
                         certificateOverride: CertificatePolicy?, skipWake: Bool) {
        let profile = selection.actual
        let target = ReachabilityTarget.forProfile(profile)
        if !skipWake, profile.wake.wakeBeforeConnect, target.tcpEndpoint != nil {
            beginWakeBeforeConnecting(selection, target: target, rdp: rdp, ssh: ssh,
                                      certificateOverride: certificateOverride)
        } else {
            checkQuickLatencyThenCollect(selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride)
        }
    }

    private func checkQuickLatencyThenCollect(_ selection: SessionRouteSelection, rdp: Credential?, ssh: Credential?,
                                              certificateOverride: CertificatePolicy?) {
        guard sameEndpoint(as: selection) else { return }
        let profile = selection.actual
        guard profile.experience.quickLatencyTest, ReachabilityTarget.forProfile(profile).tcpEndpoint != nil else {
            collectCredentials(selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride)
            return
        }
        let id = selection.original.id
        reportStatus(.selectingRoute, for: id)
        routeTasks[id] = Task { [weak self] in
            let latency = await ConnectionSpeedTest.quickLatency(profile: profile)
            guard let self, !Task.isCancelled else { return }
            self.routeTasks[id] = nil
            self.reportStatus(nil, for: id)
            guard self.sameEndpoint(as: selection) else { return }
            if let latency, latency.attempts > 0 {
                let record = SpeedTestHistoryRecord(profileID: id, routeID: selection.route?.id,
                    kind: .quick, measurement: ConnectionSpeedMeasurement(latency: latency))
                let store = self.metrics.store
                let maximumAge = Double(max(1, AppSettings.metricsRetentionDays)) * 86400
                Task(priority: .utility) { try? await store.recordSpeedTest(record, maximumAge: maximumAge) }
            }
            self.collectCredentials(selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride)
        }
    }

    private func cancelRouteSelection(_ profileID: UUID) {
        guard let task = routeTasks.removeValue(forKey: profileID) else { return }
        task.cancel()
        connectionTimings[profileID] = nil
        if sessions[profileID] == nil {
            qualityRestarts[profileID] = nil
            reachability?.release(profileID)
        }
        reportStatus(nil, for: profileID)
    }

    // MARK: Network wake

    func canWake(_ profileID: UUID) -> Bool {
        guard statuses[profileID] == nil, wakeTasks[profileID] == nil,
              let profile = library.profile(id: profileID) else { return false }
        return profile.wake.validationIssues(requireMAC: true).isEmpty
    }

    func wake(_ profileID: UUID) {
        guard canWake(profileID), let profile = library.profile(id: profileID) else { return }
        wakeTasks[profileID] = Task { [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { self.wakeTasks[profileID] = nil } }
            do {
                try await WakeOnLAN.send(options: profile.wake)
                guard !Task.isCancelled else { return }
                let target = ReachabilityTarget.forProfile(SessionRouteSelection.preview(for: profile)?.actual ?? profile)
                self.manualWakeNotices[profileID] = target.tcpEndpoint == nil
                    ? "已发送唤醒包" : "已发送唤醒包，等待上线…"
                let monitor = self.reachability
                AppNotifications.shared.watchWake(profile, target: target, probe: { [weak monitor] target, timeout in
                    guard let monitor else { return .cancelled }
                    return await monitor.probeWakingDevice(profileID, target: target, timeout: timeout)
                }, finished: { [weak self] in
                    self?.manualWakeNotices[profileID] = nil
                    self?.reachability?.refresh()
                })
            } catch {
                guard !Task.isCancelled else { return }
                self.presentWakeError(error, profile: profile)
            }
        }
    }

    func connectWithoutWake(from failure: SessionFailure) {
        activeSheet = nil
        let (rdp, ssh) = reusableCredentials(from: failure)
        start(failure.profileID, rdp: rdp, ssh: ssh, certificateOverride: nil, skipWake: true,
              previous: failure.launchSelection)
    }

    /// Y4 唤醒后重试: wakes the device when it does not answer, then connects, whatever its auto-wake
    /// setting. The error page offers it only with a MAC address.
    func wakeAndRetry(from failure: SessionFailure) {
        activeSheet = nil
        let id = failure.profileID
        guard reopenTasks[id] == nil, wakeTasks[id] == nil, routeTasks[id] == nil, sessions[id] == nil,
              tunnels[id] == nil, let profile = library.profile(id: id), profile.validationIssues().isEmpty,
              let selection = failure.launchSelection.flatMap({ sameEndpoint(as: $0) ? $0 : nil })
                ?? SessionRouteSelection.preview(for: profile) else { return }
        let target = ReachabilityTarget.forProfile(selection.actual)
        guard target.tcpEndpoint != nil else {
            wake(id)
            return
        }
        let (rdp, ssh) = reusableCredentials(from: failure)
        connectionTimings[id] = ConnectionTimingCapture()
        passwordUnlock.beginAttempt(id)
        beginWakeBeforeConnecting(selection, target: target, rdp: rdp, ssh: ssh, certificateOverride: nil)
    }

    /// Y4 网络恢复后自动重试 (131, 141, 147): the sheet counts down while the network (A's monitor)
    /// and then the device's remote desktop (`RDPProbe`) are awaited for the recovery window, then it
    /// connects with the credentials the failed attempt still holds. 取消自动重连 stops it.
    func retryWhenNetworkReturns(from failure: SessionFailure) {
        let id = failure.profileID
        guard reopenTasks[id] == nil, wakeTasks[id] == nil, routeTasks[id] == nil, sessions[id] == nil,
              let profile = library.profile(id: id),
              let selection = failure.launchSelection.flatMap({ sameEndpoint(as: $0) ? $0 : nil })
                ?? SessionRouteSelection.preview(for: profile) else { return }
        let target = ReachabilityTarget.forProfile(selection.actual)
        guard target.tcpEndpoint != nil else { return }
        let (rdp, ssh) = reusableCredentials(from: failure)
        let deadline = ContinuousClock.now + ReconnectPolicy.recoveryWindow
        var waiting = failure
        waiting.reconnectDeadline = Date().addingTimeInterval(Double(ReconnectPolicy.recoverySeconds))
        activeSheet = .failure(waiting)
        reportStatus(.waitingToReconnect, for: id)
        reopenTasks[id] = Task { [weak self] in
            guard let self else { return }
            var answered = false
            while !Task.isCancelled, ContinuousClock.now < deadline {
                guard await self.networkAvailability.wait(until: deadline) else { break }
                let remaining = ContinuousClock.now.duration(to: deadline)
                guard remaining > .zero else { break }
                let result = await target.probe(timeout: min(.seconds(2), remaining)) ?? .otherError
                if result.isReachable {
                    answered = true
                    break
                }
                if result == .localNetworkDenied || result == .cancelled { break }
                try? await Task.sleep(for: .seconds(2))
            }
            guard !Task.isCancelled else { return }
            self.reopenTasks[id] = nil
            self.removeWaitingSheet(for: id)
            self.reportStatus(nil, for: id)
            if answered {
                self.start(id, rdp: rdp, ssh: ssh, certificateOverride: nil, previous: selection)
            } else if self.library.profile(id: id) != nil {
                self.presentFailure(failure)
                self.notifyReconnectFailed(failure)
            }
        }
    }

    private func reusableCredentials(from failure: SessionFailure) -> (Credential?, Credential?) {
        guard let selection = failure.launchSelection, sameEndpoint(as: selection) else { return (nil, nil) }
        return (failure.rdpCredential, failure.sshCredential)
    }

    private func beginWakeBeforeConnecting(_ selection: SessionRouteSelection, target: ReachabilityTarget,
                                           rdp: Credential?, ssh: Credential?,
                                           certificateOverride: CertificatePolicy?) {
        let profile = selection.actual
        let id = profile.id
        connectionTimings[id]?.begin(.wake)
        reportStatus(.checkingBeforeWake, for: id)
        wakeTasks[id] = Task { [weak self] in
            guard let self else { return }
            let probe = await target.probe(timeout: .milliseconds(1500)) ?? .otherError
            guard !Task.isCancelled else { return }
            if probe.isReachable {
                self.finishWake(id)
                self.checkQuickLatencyThenCollect(selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride)
                return
            }
            do {
                if probe == .localNetworkDenied { throw WakeError.localNetworkDenied }
                let deadline = ContinuousClock.now + .seconds(profile.wake.waitSeconds)
                self.reportStatus(.waking(until: Date().addingTimeInterval(Double(profile.wake.waitSeconds))), for: id)
                try await WakeOnLAN.send(options: profile.wake)
                try Task.checkCancellation()
                self.wakePollRequest = WakePollRequest(profileID: id)
                let awake = try await self.waitForWake(target, until: deadline)
                try Task.checkCancellation()
                self.finishWake(id)
                if awake {
                    AppNotifications.shared.post(.deviceAwake, title: "“\(profile.name)”已经上线",
                                                 body: "唤醒成功，正在连接。", replacing: id)
                    self.checkQuickLatencyThenCollect(selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride)
                } else {
                    var failure = self.localFailure(profile, title: "唤醒后 \(profile.wake.waitSeconds) 秒内没有上线",
                                                    detail: "请检查设备的唤醒设置或稍后重试。", action: .retry,
                                                    rdp: rdp, ssh: ssh, use: rdp?.use ?? .typed(remember: false))
                    failure.launchSelection = selection
                    failure.canConnectWithoutWake = true
                    self.presentFailure(failure)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self.finishWake(id)
                self.presentWakeError(error, profile: profile)
            }
        }
    }

    /// RDP targets wait for the RDP server's reply: a forwarder or TUN proxy accepts before the machine is up.
    private func waitForWake(_ target: ReachabilityTarget, until deadline: ContinuousClock.Instant) async throws -> Bool {
        while !Task.isCancelled {
            let start = ContinuousClock.now
            let remaining = start.duration(to: deadline)
            guard remaining > .zero else { return false }
            let result = await target.probe(timeout: min(.milliseconds(1500), remaining)) ?? .otherError
            if result == .localNetworkDenied { throw WakeError.localNetworkDenied }
            if result.isReachable {
                try await Task.sleep(for: .seconds(3))
                return true
            }
            try await Task.sleep(until: min(start + .seconds(2), deadline), clock: ContinuousClock())
        }
        return false
    }

    private func presentWakeError(_ error: Error, profile: ConnectionProfile) {
        var failure = localFailure(profile, title: "无法发送唤醒包", detail: error.localizedDescription,
                                   action: .editConnection, rdp: nil, ssh: nil, use: .typed(remember: false))
        failure.offersLocalNetworkSettings = (error as? WakeError) == .localNetworkDenied
        presentFailure(failure)
    }

    private func finishWake(_ profileID: UUID) {
        connectionTimings[profileID]?.end(.wake)
        wakeTasks[profileID] = nil
        reportStatus(nil, for: profileID)
    }

    private func clearManualWake(_ profileID: UUID) {
        AppNotifications.shared.cancelWakeWatch(profileID)
        manualWakeNotices[profileID] = nil
    }

    private func cancelWake(_ profileID: UUID) {
        clearManualWake(profileID)
        guard let task = wakeTasks[profileID] else { return }
        task.cancel()
        finishWake(profileID)
        connectionTimings[profileID] = nil
    }

    private func readStartupPassword(for selection: SessionRouteSelection, kind: SecretKind = .rdp) async -> String? {
        let id = selection.original.id
        guard !Task.isCancelled, sameEndpoint(as: selection), passwordUnlock.mayRead(for: id) else { return nil }
        connectionTimings[id]?.begin(.keychain)
        let passwords = savedPasswords
        let saved = await StartupSavedPasswords.readOnWorker {
            passwords.password(for: selection, kind: kind, intent: .userInitiated)
        }
        guard !Task.isCancelled else { return nil }
        connectionTimings[id]?.end(.keychain)
        guard sameEndpoint(as: selection), passwordUnlock.mayRead(for: id) else { return nil }
        return saved
    }

    /// Resolves all missing credentials for this attempt before starting an engine.
    private func collectCredentials(_ selection: SessionRouteSelection, rdp: Credential?, ssh: Credential?,
                                    certificateOverride: CertificatePolicy?) {
        let id = selection.original.id
        guard sameEndpoint(as: selection) else { return }
        let needsSSH = Self.needsSSHPassword(selection.actual)
        if let rdp, !needsSSH || ssh != nil {
            launch(selection: selection, rdp: rdp, ssh: needsSSH ? ssh : nil,
                   certificateOverride: certificateOverride)
            return
        }

        let temporary = isDocumentSession(id)
        routeTasks[id] = Task { [weak self] in
            guard let self else { return }
            await self.preparingSavedPasswords()?.value
            let credentials = await self.savedCredentials(selection, rdp: rdp, ssh: needsSSH ? ssh : nil,
                                                          documentSession: temporary)
            guard !Task.isCancelled else { return }
            self.routeTasks[id] = nil
            guard self.isDocumentSession(id) == temporary, self.sameEndpoint(as: selection),
                  let credentials else { return }
            if let rdp = credentials.rdp, !needsSSH || credentials.ssh != nil {
                self.launch(selection: selection, rdp: rdp, ssh: credentials.ssh,
                            certificateOverride: certificateOverride)
                return
            }
            let kind: SecretKind = needsSSH && credentials.ssh == nil ? .ssh : .rdp
            let request = PasswordRequest(profileID: id, kind: kind, certificateOverride: certificateOverride,
                                          message: self.lockedNotice(selection, kind: kind),
                                          remember: !temporary, mayRemember: !temporary,
                                          rdp: credentials.rdp, ssh: credentials.ssh, selection: selection)
            self.presentPassword(request)
        }
    }

    private func savedCredentials(_ selection: SessionRouteSelection, rdp: Credential?, ssh: Credential?,
                                  documentSession: Bool)
        async -> (rdp: Credential?, ssh: Credential?)? {
        let id = selection.original.id
        let needsSSH = Self.needsSSHPassword(selection.actual) && ssh == nil
        guard !Task.isCancelled, sameEndpoint(as: selection) else { return nil }
        if documentSession {
            let desktop = rdp == nil ? await readDocumentPassword(for: selection) : nil
            return (rdp ?? desktop.map { Credential(secret: $0, use: .document) }, nil)
        }
        if passwordUnlock.needsVerification(for: id),
           (needsSSH && savedPasswords.hasPassword(for: selection, kind: .ssh))
            || (rdp == nil && savedPasswords.hasPassword(for: selection)) {
            await passwordUnlock.verify(for: id, device: selection.original.name)
        }
        guard !Task.isCancelled, sameEndpoint(as: selection) else { return nil }
        var tunnelPassword = ssh
        if needsSSH {
            guard let secret = await readStartupPassword(for: selection, kind: .ssh) else { return (rdp, nil) }
            tunnelPassword = Credential(secret: secret, use: .saved)
        }
        if let rdp { return (rdp, tunnelPassword) }
        let desktopPassword = await readStartupPassword(for: selection)
        return (desktopPassword.map { Credential(secret: $0, use: .saved) }, tunnelPassword)
    }

    /// Why a saved password was not used.
    private func lockedNotice(_ selection: SessionRouteSelection, kind: SecretKind) -> String? {
        if isDocumentSession(selection.original.id) {
            guard let source = fileCredentialRoutes[selection.original.id],
                  !passwordUnlock.mayRead(for: source.original.id), sameEndpoint(as: source),
                  savedPasswords.hasPassword(for: source) else { return nil }
            return "没有通过身份验证，这次请手动输入密码。"
        }
        guard !passwordUnlock.mayRead(for: selection.original.id),
              savedPasswords.hasPassword(for: selection, kind: kind) else { return nil }
        return "没有通过身份验证，这次请手动输入密码。"
    }

    private static func needsSSHPassword(_ profile: ConnectionProfile) -> Bool {
        profile.tunnel.enabled && profile.tunnel.authentication == .password
    }

    private func launch(selection: SessionRouteSelection, rdp: Credential, ssh: Credential?,
                        certificateOverride: CertificatePolicy?, announcesRouteSwitch: Bool = false,
                        restoredWindow: EngineStats? = nil, automaticallyReopened: Bool = false,
                        checkedDirectAddress: Bool = false,
                        directAddress: DirectAddressSelection? = nil) {
        let profileID = selection.original.id
        guard sameEndpoint(as: selection) else {
            qualityRestarts[profileID] = nil
            return
        }
        if connectionTimings[profileID] == nil { connectionTimings[profileID] = ConnectionTimingCapture() }
        if let pending = warmTunnels.waitingTask(for: selection) {
            connectionTimings[profileID]?.begin(.ssh)
            reportStatus(.tunneling, for: profileID)
            routeTasks[profileID] = Task { [weak self] in
                _ = await pending.value
                guard let self, !Task.isCancelled else { return }
                self.routeTasks[profileID] = nil
                self.connectionTimings[profileID]?.end(.ssh)
                self.reportStatus(nil, for: profileID)
                self.launch(selection: selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride,
                            announcesRouteSwitch: announcesRouteSwitch, restoredWindow: restoredWindow,
                            automaticallyReopened: automaticallyReopened)
            }
            return
        }

        if !isDocumentSession(profileID), !checkedDirectAddress, AppSettings.engineSource == .bundled,
           DirectAddressSelection.eligible(for: selection.actual) {
            connectionTimings[profileID]?.begin(.route)
            reportStatus(.selectingRoute, for: profileID)
            routeTasks[profileID] = Task { [weak self] in
                let address = await DirectAddressSelection.select(for: selection.actual)
                guard let self, !Task.isCancelled else { return }
                self.routeTasks[profileID] = nil
                self.connectionTimings[profileID]?.end(.route)
                self.reportStatus(nil, for: profileID)
                self.launch(selection: selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride,
                            announcesRouteSwitch: announcesRouteSwitch, restoredWindow: restoredWindow,
                            automaticallyReopened: automaticallyReopened, checkedDirectAddress: true, directAddress: address)
            }
            return
        }
        powerQuality.refresh()
        let usesPowerQuality = powerQuality.isActive
        var profile = selection.actual.applyingSessionQuality(powerSaving: usesPowerQuality)
        if let fullscreen = restoredWindow?.fullscreen {
            profile.display.windowMode = fullscreen ? .fullscreen : .windowed
        }
        func fail(_ title: String, _ detail: String, _ action: RecoveryAction, keepPasswords: Bool) {
            presentFailure(localFailure(profile, title: title, detail: detail, action: action,
                                        rdp: keepPasswords ? rdp : nil, ssh: keepPasswords ? ssh : nil,
                                        use: rdp.use, selection: selection))
        }

        let executableURL: URL
        switch resolveEngine() {
        case .success(let url): executableURL = url
        case .failure(let error):
            fail("找不到会话引擎", error.errorDescription ?? "\(error)", .retry, keepPasswords: true)
            return
        }
        if AppSettings.engineSource != .bundled {
            SessionAppBundles.logger.debug("Using the configured external engine without a session Dock app")
        }

        if profile.experience.persistBitmapCache {
            do {
                _ = try bitmapCache.prepare(for: profileID)
            } catch {
                fail("无法准备图像缓存", error.localizedDescription, .editConnection, keepPasswords: false)
                return
            }
        }

        if profile.devices.transferFolder {
            do {
                try TransferFolder.prepare(for: profile)
            } catch {
                fail("无法创建中转文件夹", error.localizedDescription, .editConnection, keepPasswords: false)
                return
            }
        }

        let deviceProblems = profile.devices.launchProblems(
            engineEnforcesReadOnly: AppSettings.engineSource == .bundled)
        if !deviceProblems.isEmpty {
            fail("共享文件夹设置有问题", deviceProblems.joined(separator: "\n"), .editConnection, keepPasswords: false)
            return
        }

        let reusableTunnel = warmTunnels.reusableTunnel(for: selection)
        var tunnelPort: Int?
        if profile.tunnel.enabled {
            guard let port = reusableTunnel?.localPort ?? SSHTunnel.choosePort(for: profileID) else {
                fail("没有可用的本机端口", "SSH 隧道需要一个 40000–49999 之间的空闲本机端口，但附近的端口都被占用了。",
                     .retry, keepPasswords: true)
                return
            }
            tunnelPort = port
        }

        let selectedAddress = AppSettings.engineSource == .bundled ? directAddress : nil
        let argumentBuilder = FreeRDPArgBuilder(supportsTextMode: AppSettings.engineSource == .bundled)
        // A desktop opens where its last windowed session ended, at that size; a quality reconnect
        // keeps the window it had. Crop and RemoteApp sessions have no desktop window to put back.
        // A desktop whose connection names a connected screen opens there, sized for it; a window
        // remembered on another screen is not put back.
        let launchScreen = AppSettings.engineSource == .bundled && remoteAppLaunches[profileID] == nil
            && cropLaunches[profileID] == nil && !isDocumentSession(profileID)
            ? profile.display.preferredScreen.flatMap { Self.connectedScreen(id: $0.id) } : nil
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
        let rememberedWindow = AppSettings.engineSource == .bundled && restoredWindow == nil
            && remoteAppLaunches[profileID] == nil && cropLaunches[profileID] == nil
            && !isDocumentSession(profileID) && SessionWindowMemory.applies(to: profile)
            ? windowMemory.frame(for: profileID).flatMap { frame in
                launchScreen.map { ScreenPlacement.window(frame, isOn: $0.frame, primaryHeight: primaryHeight) } ?? true
                    ? frame : nil
            } : nil
        // Without a chosen screen the desktop is sized for the screen the remembered window is on.
        let sizingScreen = launchScreen ?? rememberedWindow.flatMap { frame in
            NSScreen.screens.first { ScreenPlacement.window(frame, isOn: $0.frame, primaryHeight: primaryHeight) }
        }
        let screen = Self.currentScreenSize(on: sizingScreen)
            .map { SessionWindowMemory.screen($0, fitting: rememberedWindow) }
        var arguments: [String]
        var preview: [String]
        do {
            arguments = try argumentBuilder.arguments(for: profile, password: rdp.secret, screen: screen,
                                                      certificateOverride: certificateOverride, tunnelPort: tunnelPort,
                                                      supportsExperimentalUDP: AppSettings.engineSource == .bundled,
                                                      directAddress: selectedAddress, routeName: selection.name)
            preview = try argumentBuilder.previewArguments(for: profile, screen: screen,
                                                           certificateOverride: certificateOverride,
                                                           tunnelPort: tunnelPort,
                                                           supportsExperimentalUDP: AppSettings.engineSource == .bundled,
                                                           directAddress: selectedAddress, routeName: selection.name)
        } catch let error as ArgumentError {
            fail("无法生成连接参数", error.message, error == .emptyPassword ? .reenterPassword : .editConnection,
                 keepPasswords: false)
            return
        } catch {
            fail("无法生成连接参数", "\(error)", .editConnection, keepPasswords: false)
            return
        }
        if let app = remoteAppLaunches[profileID] {
            do throws(RemoteAppError) {
                if remoteAppScanLaunchIDs[profileID] == app.id, !library.temporaryIDs.contains(profileID) {
                    let policy = certificateOverride ?? profile.security.certificatePolicy
                    arguments = try RemoteAppScan.connectionArguments(arguments, app: app, certificatePolicy: policy)
                    preview = try RemoteAppScan.connectionArguments(preview, app: app, certificatePolicy: policy)
                } else if isDocumentSession(profileID) {
                    arguments = try RDPFileConnection.engineArguments(arguments, app: app)
                    preview = try RDPFileConnection.engineArguments(preview, app: app)
                } else {
                    arguments = try RemoteAppLaunch.arguments(arguments, app: app)
                    preview = try RemoteAppLaunch.arguments(preview, app: app)
                }
            } catch {
                fail("无法打开远程程序", error.message, .editConnection, keepPasswords: false)
                remoteAppLaunches[profileID] = nil
                return
            }
        }
        let crop = cropLaunches[profileID]
        if let crop {
            guard AppSettings.engineSource == .bundled else {
                cropLaunches[profileID] = nil
                fail("无法打开 Mac 程序", "Mac 程序要用 Soleil 自带的会话引擎，请在设置里切回内置引擎。", .editConnection,
                     keepPasswords: false)
                return
            }
            arguments = crop.arguments(arguments)
            preview = crop.arguments(preview)
        }

        let documentSession = isDocumentSession(profileID)
        if !documentSession { SessionLogs.prune() }
        var environment = argumentBuilder.environment(for: profile)
        environment.merge(RemoteAppTrayLaunch.environment(for: preview, bundled: AppSettings.engineSource == .bundled,
                                                         enabled: RemoteAppTraySettings.enabled,
                                                         deviceName: profile.name,
                                                         deviceSymbol: DeviceIconCatalog.icon(for: profile.iconID).symbol,
                                                         deviceID: profile.id)) { _, override in override }
        if crop != nil { environment[CropLaunch.environmentVariable] = "1" }
        if !documentSession, RemoteAppDock.enabled, AppSettings.engineSource == .bundled,
           preview.contains(where: { $0.hasPrefix("/app:program:") }) {
            environment["SOLEIL_RAIL_DOCK"] = "1"
        }
        let troubleshooting = profile.diagnostics.troubleshootNextConnection
        if AppSettings.engineSource == .bundled {
            environment["SOLEIL_STATS_INTERVAL_MS"] = troubleshooting ? "250" : "1000"
            // Crop sessions have no window of their own to put back.
            if crop == nil, let position = restoredWindow?.windowRestoreValue ?? rememberedWindow {
                environment[FreeRDPArgBuilder.restoreWindowVariable] = position
            }
            if let launchScreen, restoredWindow == nil {
                environment[ScreenPlacement.displayPointVariable] =
                    ScreenPlacement.sdlCenter(of: launchScreen.frame, primaryHeight: primaryHeight)
            }
        }
        if troubleshooting && AppSettings.engineSource == .bundled { environment["WLOG_LEVEL"] = "DEBUG" }
        var header = argumentBuilder.shellCommand(executable: executableURL.path, previewArguments: preview,
                                                  environment: environment)
        var sshArguments: [String] = []
        var sshDirectory: URL?
        if let tunnelPort, reusableTunnel == nil {
            do {
                let directory = try SSHTunnel.makePrivateDirectory()
                sshDirectory = directory
                sshArguments = SSHTunnelCommand.arguments(
                    for: profile.tunnel, localPort: tunnelPort,
                    targetHost: profile.host.trimmingCharacters(in: .whitespaces), targetPort: profile.port,
                    controlPath: directory.appendingPathComponent("c").path,
                    networkTuning: profile.experience.networkTuning)
                if troubleshooting { sshArguments.insert("-v", at: 0) }
            } catch {
                fail("无法启动 SSH 隧道", error.localizedDescription, .retry, keepPasswords: true)
                return
            }
            header += "\n[Soleil] SSH 隧道：" + ([SSHTunnelCommand.executablePath] + sshArguments)
                .map(ShellWords.quote).joined(separator: " ")
        }
        let control = AppSettings.engineSource == .bundled ? try? EngineControlServer() : nil
        if let control { environment["SOLEIL_CONTROL_SOCKET"] = control.socketPath }
        let prepared = PreparedLaunch(
            executableURL: executableURL,
            usesSessionBundle: AppSettings.engineSource == .bundled && !documentSession
                && !library.temporaryIDs.contains(profileID) && crop == nil && environment["SOLEIL_RAIL_DOCK"] == nil,
            request: SessionLaunchRequest(arguments: arguments, logHeader: documentSession ? "" : header,
                logFileURL: documentSession ? nil : SessionLogs.newLogFileURL(profileName: profile.name)),
            environment: environment, control: control, announcesRouteSwitch: announcesRouteSwitch,
            usesPowerQuality: usesPowerQuality, resolvedAddress: selectedAddress?.numericAddress,
            automaticallyReopened: automaticallyReopened)

        if reusableTunnel != nil, let warmed = warmTunnels.take(for: selection) {
            let tunnel = warmed.tunnel
            connectionTimings[profileID]?.timing.reusedSSH = true
            if connectionTimings[profileID]?.timing.preparation[.ssh] == nil {
                connectionTimings[profileID]?.timing.preparation[.ssh] = 0
            }
            tunnels[profileID] = LiveTunnel(tunnel: tunnel, responder: nil, revision: warmed.revision)
            startEngine(prepared, profile: profile, selection: selection, rdp: rdp, ssh: nil,
                        certificateOverride: certificateOverride)
            if tunnels[profileID]?.tunnel === tunnel { observeTunnel(tunnel, profile: profile, ssh: nil) }
            return
        }
        if reusableTunnel != nil {
            // The warm process exited between preparation and transfer of ownership.
            launch(selection: selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride,
                   announcesRouteSwitch: announcesRouteSwitch, restoredWindow: restoredWindow,
                   automaticallyReopened: automaticallyReopened)
            return
        }

        guard let tunnelPort, let sshDirectory else {
            startEngine(prepared, profile: profile, selection: selection, rdp: rdp, ssh: nil, certificateOverride: certificateOverride)
            return
        }
        startTunnel(profile, selection: selection, localPort: tunnelPort, arguments: sshArguments, directory: sshDirectory,
                    rdp: rdp, ssh: ssh) { [weak self] in
            self?.startEngine(prepared, profile: profile, selection: selection, rdp: rdp, ssh: ssh,
                              certificateOverride: certificateOverride)
        }
    }

    private func startEngine(_ prepared: PreparedLaunch, profile: ConnectionProfile, selection: SessionRouteSelection,
                             rdp: Credential, ssh: Credential?, certificateOverride: CertificatePolicy?) {
        let profileID = profile.id
        guard sameEndpoint(as: selection) else {
            qualityRestarts[profileID] = nil
            stopTunnel(profileID)
            return
        }
        let target = SessionProbeTarget(profile, resolvedAddress: prepared.resolvedAddress)
        let documentSession = isDocumentSession(profileID)
        let tunnelPort = tunnels[profileID]?.tunnel.localPort
        if tunnelPort == nil { reportStatus(.selectingRoute, for: profileID) }
        routeTasks[profileID] = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            // The bundle actor signs off the main thread, concurrently with the existing probe.
            // Structured cancellation also covers a device deleted while waiting for its turn.
            let bundles = self.library.sessionBundles
            let device = self.library.profile(id: profileID) ?? selection.original
            async let executable = prepared.usesSessionBundle
                ? bundles.executable(for: device, fallback: prepared.executableURL) : prepared.executableURL
            let occupied = await self.reachability?.hold(target, for: profileID) ?? false
            let latency = documentSession ? nil
                : await target.measureBeforeConnecting(tunnelPort: tunnelPort, hasMatchingSession: occupied)
            let resolved = await executable
            guard !Task.isCancelled else { return }
            self.routeTasks[profileID] = nil
            self.runEngine(prepared, executable: resolved, profile: profile, selection: selection, rdp: rdp, ssh: ssh,
                           certificateOverride: certificateOverride, preconnectionLatency: latency)
        }
    }

    private func runEngine(_ prepared: PreparedLaunch, executable: URL,
                           profile: ConnectionProfile, selection: SessionRouteSelection,
                           rdp: Credential, ssh: Credential?, certificateOverride: CertificatePolicy?,
                           preconnectionLatency: PreconnectionLatency?) {
        let profileID = profile.id
        guard sameEndpoint(as: selection) else {
            reachability?.release(profileID)
            qualityRestarts[profileID] = nil
            stopTunnel(profileID)
            reportStatus(nil, for: profileID)
            return
        }
        let connectionTiming = connectionTimings.removeValue(forKey: profileID) ?? ConnectionTimingCapture()
        let session: any RDPSession
        do {
            var request = prepared.request
            if executable != prepared.executableURL {
                request.logHeader = request.logHeader.replacingOccurrences(
                    of: ShellWords.quote(prepared.executableURL.path), with: ShellWords.quote(executable.path))
            }
            do {
                session = try SDLFreeRDPEngine(executableURL: executable, environmentOverrides: prepared.environment)
                    .start(request)
            } catch where executable != prepared.executableURL {
                SessionAppBundles.logger.error("Session app could not start, using the original engine")
                session = try SDLFreeRDPEngine(executableURL: prepared.executableURL,
                                               environmentOverrides: prepared.environment).start(prepared.request)
            }
        } catch {
            reachability?.release(profileID)
            stopTunnel(profileID)
            reportStatus(nil, for: profileID)
            if let profile = library.profile(id: profileID) {
                presentFailure(localFailure(profile, title: "无法启动会话引擎", detail: error.localizedDescription,
                                            action: .retry, rdp: rdp, ssh: ssh, use: rdp.use, selection: selection))
            }
            return
        }

        prepared.control?.expect(processID: session.processIdentifier)
        setStatus(.launching, profile: profile, selection: selection, session: session)
        sessions[profileID]?.control = prepared.control
        sessions[profileID]?.usesPowerQuality = prepared.usesPowerQuality
        sessions[profileID]?.windowActivation = ReconnectPolicy.WindowActivation(
            automaticallyReopened: prepared.automaticallyReopened)
        sessions[profileID]?.announcesRouteSwitch = prepared.announcesRouteSwitch
        if !isDocumentSession(profileID) {
            let tunnel = tunnels[profileID]?.tunnel
            metrics.start(profile: profile, session: session, logFileURL: prepared.request.logFileURL,
                          sshPID: tunnel?.processIdentifier, controlPath: tunnel?.controlPath,
                          preconnectionLatency: preconnectionLatency, routeName: selection.name, routeID: selection.route?.id,
                          connectionTiming: connectionTiming)
        }
        if profile.diagnostics.troubleshootNextConnection, var current = library.profile(id: profileID),
           current.diagnostics.troubleshootNextConnection {
            current.diagnostics.troubleshootNextConnection = false
            library.update(current)
        }
        let events = session.events
        Task { [weak self] in
            for await event in events {
                guard let self, self.sessions[profileID]?.session === session else { break }
                self.handle(event, profile: profile, selection: selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride)
            }
        }
        Task { [weak self] in
            try? await Task.sleep(for: Self.noEventGracePeriod)
            self?.promoteIfSilent(profileID, session: session, rdp: rdp)
        }
    }

    // MARK: SSH tunnel

    /// Starts `ssh -L` and runs `launchEngine` once the local end accepts connections.
    private func startTunnel(_ profile: ConnectionProfile, selection: SessionRouteSelection, localPort: Int, arguments: [String], directory: URL,
                             rdp: Credential, ssh: Credential?,
                             then launchEngine: @escaping @MainActor () -> Void) {
        let profileID = profile.id
        connectionTimings[profileID]?.begin(.ssh)
        let live: LiveTunnel
        do {
            live = try startTunnelProcess(profile: profile, port: localPort, arguments: arguments,
                                          directory: directory, ssh: ssh)
        } catch {
            presentFailure(localFailure(profile, title: "无法启动 SSH 隧道", detail: error.localizedDescription,
                                        action: .retry, rdp: rdp, ssh: ssh, use: rdp.use, selection: selection))
            return
        }
        tunnels[profileID] = live
        reportStatus(.tunneling, for: profileID)

        let tunnel = live.tunnel
        Task { [weak self] in
            do throws(SSHTunnelWaitError) {
                try await tunnel.waitUntilReady()
                self?.tunnelReady(profile, selection: selection, tunnel: tunnel, ssh: ssh, then: launchEngine)
            } catch {
                self?.tunnelFailed(profile, selection: selection, tunnel: tunnel, error: error, rdp: rdp, ssh: ssh)
            }
        }
    }

    private func startTunnelProcess(profile: ConnectionProfile, port: Int, arguments: [String], directory: URL,
                                    ssh: Credential?) throws -> LiveTunnel {
        var responder: AskpassResponder?
        do {
            if Self.needsSSHPassword(profile) {
                guard let ssh else {
                    throw SSHTunnelFailure(title: "缺少 SSH 密码", detail: "请重新连接并输入 SSH 密码。")
                }
                responder = try AskpassResponder(secret: ssh.secret)
            }
            let tunnel = SSHTunnel(arguments: arguments, environment: responder?.environment ?? [:],
                                   localPort: port, controlPath: directory.appendingPathComponent("c").path,
                                   privateDirectory: directory)
            let revision = responder == nil ? SSHTunnelReuseRevision.capture(for: profile) : nil
            try tunnel.start()
            responder?.expect(parent: tunnel.processIdentifier)
            return LiveTunnel(tunnel: tunnel, responder: responder, revision: revision)
        } catch {
            responder?.stop()
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }

    private func tunnelReady(_ profile: ConnectionProfile, selection: SessionRouteSelection, tunnel: SSHTunnel, ssh: Credential?,
                             then launchEngine: @MainActor () -> Void) {
        let profileID = profile.id
        guard let live = tunnels[profileID], live.tunnel === tunnel else {
            tunnel.stop()
            return
        }
        connectionTimings[profileID]?.end(.ssh)
        // Logged in: no further password answers.
        live.responder?.stop()
        guard sameEndpoint(as: selection) else {
            qualityRestarts[profileID] = nil
            stopTunnel(profileID)
            return
        }
        if let ssh { passwordAccepted(ssh, kind: .ssh, selection: selection) }
        launchEngine()
        observeTunnel(tunnel, profile: profile, ssh: ssh)
    }

    private func tunnelFailed(_ profile: ConnectionProfile, selection: SessionRouteSelection, tunnel: SSHTunnel, error: SSHTunnelWaitError,
                              rdp: Credential, ssh: Credential?) {
        let profileID = profile.id
        // Gone already: the user cancelled it.
        guard tunnels[profileID]?.tunnel === tunnel else { return }
        stopTunnel(profileID)
        guard library.profile(id: profileID) != nil else { return }
        let server = profile.tunnel.summary

        let failure: SSHTunnelFailure
        let lines: [String]
        switch error {
        case .cancelled:
            return
        case let .exited(status, stderr):
            failure = SSHTunnelFailure.describe(stderr: stderr, exitStatus: status, server: server)
            lines = stderr
        case let .timedOut(stderr):
            let last = stderr.last { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            failure = SSHTunnelFailure(title: "SSH 隧道建立超时",
                                       detail: "45 秒内没有完成到 \(server) 的登录和端口转发。"
                                           + (last.map { "ssh 最后输出：\($0)" } ?? "请检查网络和 SSH 服务器。"))
            lines = stderr
        }

        let action: RecoveryAction
        if failure.passwordRejected && profile.tunnel.authentication == .password {
            if ssh?.use.isSaved == true, sameEndpoint(as: selection) { savedPasswords.remove(for: profileID, kind: .ssh) }
            action = .reenterSSHPassword
        } else if failure.passwordRejected {
            action = .editConnection
        } else {
            action = .retry
        }
        presentFailure(SessionFailure(
            profileID: profileID, profileName: profile.name,
            error: SessionError(code: -1, tag: nil, title: failure.title, detail: failure.detail, action: action),
            logTail: lines.map { "[ssh] \($0)" }, logFileURL: nil,
            password: rdp.secret, passwordUse: rdp.use,
            // A rejected SSH password is not kept; its use still decides the sheet's message.
            sshPassword: action == .reenterSSHPassword ? nil : ssh?.secret, sshPasswordUse: ssh?.use,
            launchSelection: selection))
    }

    private func stopTunnel(_ profileID: UUID, retaining selection: SessionRouteSelection? = nil) {
        let recovering = tunnelRecoveryTasks.removeValue(forKey: profileID)
        recovering?.cancel()
        guard let live = tunnels.removeValue(forKey: profileID) else { return }
        live.responder?.stop()
        let retained = if let selection, !stoppingTunnelsForQuit, recovering == nil, live.responder == nil {
            warmTunnels.retain(live.tunnel, for: selection, revision: live.revision)
        } else {
            false
        }
        if !retained { live.tunnel.stop() }
        if sessions[profileID] == nil { reportStatus(nil, for: profileID) }
    }

    private func observeTunnel(_ tunnel: SSHTunnel, profile: ConnectionProfile, ssh: Credential?) {
        tunnel.onExit { [weak self, weak tunnel] status in
            Task { @MainActor in
                guard let self, let tunnel, !tunnel.wasStopped else { return }
                let stderr = await tunnel.finalStderr()
                self.recoverTunnel(tunnel, profile: profile, ssh: ssh, status: status, stderr: stderr)
            }
        }
    }

    private func recoverTunnel(_ tunnel: SSHTunnel, profile: ConnectionProfile, ssh: Credential?,
                               status: Int32, stderr: [String]) {
        let id = profile.id
        guard tunnels[id]?.tunnel === tunnel, tunnelRecoveryTasks[id] == nil,
              let live = sessions[id], !live.userRequestedStop else { return }
        metrics.updateTunnel(for: id, sshPID: nil, controlPath: nil)
        guard ReconnectPolicy.shouldRestartTunnel(stderr: stderr, exitStatus: status) else {
            terminalTunnelFailures[id] = SSHTunnelFailure.describe(stderr: stderr, exitStatus: status,
                                                                   server: profile.tunnel.summary)
            return
        }
        guard live.status.hasConnected, canReuseCredentials(from: live.selection, ssh: ssh) else { return }
        let port = tunnel.localPort
        let deadline = ContinuousClock.now + ReconnectPolicy.recoveryWindow
        tunnelRecoveryTasks[id] = Task { [weak self] in
            guard let self else { return }
            await ReconnectPolicy.restartTunnel(until: deadline, waitForNetwork: self.networkAvailability.wait(until:)) {
                attempt, remaining in
                await self.attemptTunnelRestart(profile: profile, port: port, ssh: ssh,
                                                attempt: attempt, remaining: remaining)
            }
            guard !Task.isCancelled else { return }
            self.tunnelRecoveryTasks[id] = nil
            if let session = self.sessions[id] { self.reportStatus(session.status, for: id) }
            if let replacement = self.tunnels[id]?.tunnel, replacement !== tunnel {
                self.observeTunnel(replacement, profile: profile, ssh: ssh)
            }
        }
        reportStatus(.tunnelReconnecting(attempt: 1), for: id)
    }

    private func attemptTunnelRestart(profile: ConnectionProfile, port: Int, ssh: Credential?, attempt: Int,
                                      remaining: Duration) async -> ReconnectPolicy.TunnelAttempt {
        let id = profile.id
        guard let session = sessions[id], !session.userRequestedStop,
              canReuseCredentials(from: session.selection, ssh: ssh) else { return .stop }
        reportStatus(.tunnelReconnecting(attempt: attempt), for: id)
        let message = "SSH 隧道第 \(attempt) 次重连"
        guard SSHTunnel.isPortFree(port) else {
            session.session.appendNote("\(message)：失败（本机端口被占用）")
            return .retry
        }

        let live: LiveTunnel
        do {
            let directory = try SSHTunnel.makePrivateDirectory()
            var arguments = SSHTunnelCommand.arguments(
                for: profile.tunnel, localPort: port, targetHost: profile.host.trimmingCharacters(in: .whitespaces),
                targetPort: profile.port, controlPath: directory.appendingPathComponent("c").path,
                networkTuning: profile.experience.networkTuning)
            if profile.diagnostics.troubleshootNextConnection { arguments.insert("-v", at: 0) }
            live = try startTunnelProcess(profile: profile, port: port, arguments: arguments, directory: directory, ssh: ssh)
        } catch {
            session.session.appendNote("\(message)：失败（无法启动 SSH）")
            return .retry
        }
        tunnels[id] = live
        defer { live.responder?.stop() }

        do throws(SSHTunnelWaitError) {
            try await live.tunnel.waitUntilReady(timeout: min(.seconds(45), remaining))
            guard !Task.isCancelled, sessions[id]?.session === session.session,
                  sameEndpoint(as: session.selection) else {
                live.tunnel.stop()
                return .stop
            }
            session.session.appendNote("\(message)：成功")
            metrics.updateTunnel(for: id, sshPID: live.tunnel.processIdentifier, controlPath: live.tunnel.controlPath)
            metrics.record(.tunnelRestart, for: id)
            return .ready
        } catch {
            live.tunnel.stop()
            guard !Task.isCancelled else { return .stop }
            if case let .exited(status, stderr) = error {
                let failure = SSHTunnelFailure.describe(stderr: stderr, exitStatus: status, server: profile.tunnel.summary)
                session.session.appendNote("\(message)：失败（\(failure.title)）")
                if failure.passwordRejected || failure.hostKeyChanged {
                    terminalTunnelFailures[id] = failure
                    return .stop
                }
            } else {
                session.session.appendNote("\(message)：失败（SSH 隧道未就绪）")
            }
            return .retry
        }
    }

    // MARK: Session events

    private func handle(_ event: SessionEvent, profile: ConnectionProfile, selection: SessionRouteSelection,
                        rdp: Credential, ssh: Credential?, certificateOverride: CertificatePolicy?) {
        let profileID = profile.id
        if case let .engine(engineEvent) = event { metrics.consume(engineEvent, for: profileID) }
        switch event {
        case .launched:
            break
        case .engine(.connecting):
            if statuses[profileID] == .launching { updateStatus(.connecting, for: profileID) }
        case .engine(.connected):
            updateStatus(.connected, for: profileID)
            completeFileStartup(profileID)
            if sameEndpoint(as: selection) { library.markConnected(id: profileID) }
            passwordAccepted(rdp, kind: .rdp, selection: selection)
            announceRouteSwitch(profileID)
            if let live = sessions[profileID] {
                if (live.remoteApp != nil && (isDocumentSession(profileID) || !RemoteAppDock.enabled || NSApp.isActive))
                    || live.crop != nil || (live.remoteApp == nil && sessions[profileID]?.windowActivation.take() == true) {
                    bringToFront(profileID)
                }
                if live.crop != nil { cropConnected?(profileID) }
            }
        case let .engine(.reconnecting(attempt, max, _)):
            onLiveSessionChanged?(profileID)
            clearRemoteAppWindows(profileID)
            updateStatus(.reconnecting(attempt: attempt, max: max), for: profileID)
        case .engine(.reconnected):
            updateStatus(.connected, for: profileID)
            sendQueuedFilePrograms(for: profileID)
            remoteAppDock?.changed(profileID)
        case let .engine(.connectionPhase(phase, _)):
            attempts.engineReached(phase, for: profileID)
        case .engine(.stats), .engine(.autodetect), .engine(.keyboardMode), .engine(.inputSource), .engine(.systemShortcuts):
            break
        case let .engine(.railWindow(window)):
            receiveRemoteAppWindow(window, profileID: profileID)
        case let .engine(.railWindowClosed(id)):
            remoteAppWindows[profileID]?.remove(id)
            remoteAppDock?.changed(profileID)
        case let .engine(.railWindowIcon(id, icon)):
            remoteAppWindows[profileID]?.updateIcon(id, icon)
            remoteAppDock?.changed(profileID)
        case .engine(.aiUserInput):
            onAIUserInput?(profileID)
        case .engine(.railLaunchSent):
            if let program = remoteApp(of: profileID) { checkRemoteAppWindow(program, profileID: profileID) }
        case let .engine(.remoteAppFailed(result, first)):
            remoteAppFailed(result, first: first, for: profileID)
        case let .engine(.cropFocus(window)):
            cropFocus?(profileID, window)
        case let .engine(.clipTransfer(transfer)):
            if let engineID = sessions[profileID]?.id { onClipTransfer?(engineID, profile.name, transfer) }
        case let .engine(.drop(paths)):
            guard !isDocumentSession(profileID), canControl(profileID), let current = library.profile(id: profileID) else { return }
            guard sameEndpoint(as: selection) else {
                library.storageMessage = "连接地址或认证配置已更改。重新连接后再拖入文件。"
                return
            }
            let files = paths.filter { $0.hasPrefix("/") }.map { URL(fileURLWithPath: $0) }
            if !files.isEmpty {
                var original = profile
                original.sessionDropDestination = current.sessionDropDestination
                onSessionDrop?(original, files)
            }
        case .engine(.hotkey(.settings)):
            NSApp.activate()
            openSettings?()
        case .engine(.hotkey(.devices)):
            NSApp.activate()
            openDeviceWindow?()
        case let .engine(.hotkey(key)):
            guard canControl(profileID) else { return }
            switch key {
            case .cad: runControl(.ctrlAltDel, for: profileID)
            case .mark: metrics.record(.marker, for: profileID)
            case .hud: onControlHotkey?(profileID, key)
            default: onControlHotkey?(profileID, key)
            }
        case .engine(.disconnected), .engine(.exit):
            // The outcome arrives with `.finished`; `disconnected` is also sent
            // for sessions that never connected.
            break
        case .finished(let outcome):
            clearRemoteAppWindows(profileID)
            if let engineID = sessions[profileID]?.id { onClipTransfersEnded?(engineID) }
            finish(profile: profile, selection: selection, outcome: outcome, rdp: rdp, ssh: ssh,
                   certificateOverride: certificateOverride)
        }
    }

    private func promoteIfSilent(_ profileID: UUID, session: any RDPSession, rdp: Credential) {
        guard let live = sessions[profileID], live.session === session, live.status == .launching else { return }
        updateStatus(.running, for: profileID)
        if isDocumentSession(profileID) { completeFileStartup(profileID) }
        if sameEndpoint(as: live.selection) { library.markConnected(id: profileID) }
        passwordAccepted(rdp, kind: .rdp, selection: live.selection)
        announceRouteSwitch(profileID)
    }

    private func announceRouteSwitch(_ profileID: UUID) {
        guard let live = sessions[profileID], live.announcesRouteSwitch, let name = live.selection.name else { return }
        sessions[profileID]?.announcesRouteSwitch = false
        library.storageMessage = "已切换到 \(name) 继续。"
    }

    /// A login got past authentication: remember the typed password, or drop
    /// a saved one the user chose not to keep.
    private func passwordAccepted(_ credential: Credential, kind: SecretKind, selection: SessionRouteSelection) {
        let profileID = selection.original.id
        guard case let .typed(remember) = credential.use, !isDocumentSession(profileID),
              let current = selection.refreshed(in: library.profile(id: profileID)) else { return }
        guard remember else {
            savedPasswords.remove(for: profileID, kind: kind)
            return
        }
        do {
            try savedPasswords.save(credential.secret, for: selection, kind: kind, current: current.original)
        } catch {
            let what = kind == .ssh ? "SSH 密码" : "密码"
            library.storageMessage = "\(what)没有保存到钥匙串：\(error.localizedDescription)"
        }
    }

    private func finish(profile previous: ConnectionProfile, selection: SessionRouteSelection, outcome rawOutcome: SessionOutcome,
                        rdp: Credential, ssh: Credential?, certificateOverride: CertificatePolicy?) {
        let profileID = previous.id
        let live = sessions[profileID]
        var outcome = rawOutcome
        outcome.terminatedByUser = rawOutcome.terminatedByUser || live?.userRequestedStop == true
        if case let .sendText(_, sessionID) = activeSheet, live?.id == sessionID { activeSheet = nil }
        let tunnel = tunnels[profileID]?.tunnel
        let tunnelLines = tunnel?.stderrTail ?? []
        let tunnelDropped = tunnel.map { $0.exitStatus != nil && !$0.wasStopped } ?? false
        let tunnelFailure = terminalTunnelFailures.removeValue(forKey: profileID)
        if let live, live.remoteApp == nil, live.crop == nil, !isDocumentSession(profileID),
           !library.temporaryIDs.contains(profileID), SessionWindowMemory.applies(to: live.profile) {
            windowMemory.remember(metrics.snapshot(for: profileID)?.engineStats, for: profileID)
        }
        metrics.finish(for: profileID, outcome: outcome)
        saveTunnelLog(tunnel?.timedStderrTail ?? [], beside: outcome.logFileURL, rdp: rdp, ssh: ssh)
        sessions[profileID]?.control?.stop()
        let startupFailure = ExitCodeCatalog.startupFailure(
            for: outcome, neverStarted: live?.status == .launching, stuckAt: progress(for: previous)?.current.title)
        let normalExit = !rawOutcome.terminatedBySignal && ExitCodeCatalog.silentCodes.contains(rawOutcome.code)
        let retention = normalExit && tunnelFailure == nil && live?.status.hasConnected == true
            && sameEndpoint(as: selection) ? selection : nil
        stopTunnel(profileID, retaining: retention)
        sessions[profileID] = nil
        onLiveSessionChanged?(profileID)
        reachability?.release(profileID)
        reportStatus(nil, for: profileID)
        let remoteAppFailure = remoteAppLaunchFailures.removeValue(forKey: profileID)
        cancelFilePrograms(for: profileID)
        if isDocumentSession(profileID) {
            let error: SessionError?
            if outcome.terminatedByUser {
                error = nil
            } else if let remoteAppFailure, let app = live?.remoteApp {
                error = RemoteAppExecResult.error(remoteAppFailure, program: app.displayName)
            } else {
                error = ExitCodeCatalog.error(for: outcome, endpoint: previous.endpoint,
                    certificatePolicy: certificateOverride ?? previous.security.certificatePolicy) ?? startupFailure
            }
            if let error {
                presentFailure(SessionFailure(profileID: profileID, profileName: previous.name, error: error,
                                              logTail: [], logFileURL: nil, password: nil))
            } else {
                endDocumentSession(profileID)
            }
            return
        }
        if invalidatedBitmapCaches.remove(profileID) != nil { removeBitmapCache(for: profileID) }
        if let restart = qualityRestarts[profileID], restart.previousSessionID == live?.id,
           let current = selection.refreshed(in: library.profile(id: profileID)) {
            launch(selection: current, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride,
                   restoredWindow: restart.window)
            return
        }
        qualityRestarts[profileID] = nil
        var activateAfterFinish = true
        defer { if activateAfterFinish { NSApp.activate() } }
        guard !outcome.terminatedByUser else { return }
        if let remoteAppFailure, let app = live?.remoteApp {
            if remoteAppScanLaunchIDs[profileID] == app.id {
                presentFailure(SessionFailure(
                    profileID: profileID, profileName: previous.name,
                    error: RemoteAppScan.launchFailure(remoteAppFailure),
                    logTail: [], logFileURL: nil, password: nil, launchSelection: selection))
                return
            }
            presentFailure(SessionFailure(
                profileID: profileID, profileName: previous.name,
                error: RemoteAppExecResult.error(remoteAppFailure, program: app.displayName),
                logTail: outcome.logTail, logFileURL: outcome.logFileURL, password: nil))
            return
        }

        let profile = library.profile(id: profileID)
        let endpoint = previous.routeDescription
        guard var error = ExitCodeCatalog.error(for: outcome, endpoint: endpoint,
                                               certificatePolicy: certificateOverride ?? previous.security.certificatePolicy)
            ?? startupFailure
        else { return }
        if error.action == .reenterPassword, rdp.use.isSaved, sameEndpoint(as: selection) {
            // The server rejected the saved password; using it again would fail the same way.
            savedPasswords.remove(for: profileID)
        }
        var logTail = outcome.logTail
        if previous.tunnel.enabled {
            if let hint = SSHTunnelFailure.targetUnreachableHint(stderr: tunnelLines, target: previous.endpoint) {
                error.detail += "\n\n" + hint
                logTail += tunnelLines.map { "[ssh] \($0)" }
            } else if tunnelDropped {
                error.detail += "\n\nSSH 隧道在会话中断开了，可能是网络中断或 SSH 服务器关闭了连接。"
                logTail += tunnelLines.map { "[ssh] \($0)" }
            }
        }
        if let tunnelFailure {
            error.title = tunnelFailure.title
            error.detail = tunnelFailure.detail
            error.action = tunnelFailure.passwordRejected && Self.needsSSHPassword(previous)
                ? .reenterSSHPassword : .editConnection
            if tunnelFailure.passwordRejected, ssh?.use.isSaved == true, sameEndpoint(as: selection) {
                savedPasswords.remove(for: profileID, kind: .ssh)
            }
        }
        let failure = SessionFailure(
            profileID: profileID, profileName: profile?.name ?? "",
            error: error, logTail: logTail, logFileURL: outcome.logFileURL,
            password: error.action == .reenterPassword ? nil : rdp.secret, passwordUse: rdp.use,
            sshPassword: error.action == .reenterSSHPassword ? nil : ssh?.secret, sshPasswordUse: ssh?.use,
            launchSelection: selection)
        if remoteAppScanLaunchIDs[profileID] == nil, tunnelFailure == nil,
           ReconnectPolicy.canReopen(outcome), canReuseCredentials(from: selection, ssh: ssh),
           canProbeRecovery(of: selection) {
            activateAfterFinish = live?.remoteApp != nil || live?.crop != nil
            scheduleReopen(failure, selection: selection, rdp: rdp, ssh: ssh, certificateOverride: certificateOverride)
        } else {
            presentFailure(failure)
        }
    }

    private func saveTunnelLog(_ lines: [SSHTunnel.StderrLine], beside log: URL?, rdp: Credential, ssh: Credential?) {
        guard let log, !lines.isEmpty else { return }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var text = lines.map { "\(formatter.string(from: $0.time)) \($0.text)" }.joined(separator: "\n") + "\n"
        for secret in [rdp.secret, ssh?.secret].compactMap({ $0 }) where !secret.isEmpty {
            text = text.replacingOccurrences(of: secret, with: "********")
        }
        let destination = log.deletingPathExtension().appendingPathExtension("tunnel.log")
        FileManager.default.createFile(atPath: destination.path, contents: Data(text.utf8),
                                       attributes: [.posixPermissions: 0o600])
    }

    private func sameEndpoint(as selection: SessionRouteSelection) -> Bool {
        selection.refreshed(in: library.profile(id: selection.original.id)) != nil
    }

    private func canReuseCredentials(from selection: SessionRouteSelection, ssh: Credential?) -> Bool {
        selection.original.reconnect.enabled && library.profile(id: selection.original.id)?.reconnect.enabled == true
            && sameEndpoint(as: selection) && (!Self.needsSSHPassword(selection.actual) || ssh != nil)
    }

    private func canProbeRecovery(of selection: SessionRouteSelection) -> Bool {
        if ReachabilityTarget.forProfile(selection.actual).tcpEndpoint != nil { return true }
        return selection.original.preferredRouteID == nil && SessionRouteSelection.choices(for: selection.original)
            .contains { ReachabilityTarget.forProfile($0.actual).tcpEndpoint != nil }
    }

    private func scheduleReopen(_ failure: SessionFailure, selection: SessionRouteSelection, rdp: Credential,
                                ssh: Credential?, certificateOverride: CertificatePolicy?) {
        let id = selection.original.id
        let deadline = ContinuousClock.now + ReconnectPolicy.recoveryWindow
        var waiting = failure
        waiting.reconnectDeadline = Date().addingTimeInterval(Double(ReconnectPolicy.recoverySeconds))
        reportStatus(.waitingToReconnect, for: id)
        presentFailure(waiting)
        reopenTasks[id] = Task { [weak self] in
            guard let self else { return }
            let reachable = await self.waitForReconnectTarget(selection, ssh: ssh, until: deadline)
            guard !Task.isCancelled else { return }
            self.reopenTasks[id] = nil
            self.removeWaitingSheet(for: id)
            self.reportStatus(nil, for: id)
            if let reachable, self.canReuseCredentials(from: selection, ssh: ssh),
               let current = reachable.refreshed(in: self.library.profile(id: id)) {
                let sameEndpoint = selection.sameEndpoint(as: current)
                // No prompt while recovering; saved passwords only while unlocked.
                let nextRDP = sameEndpoint ? rdp : (self.passwordUnlock.allowsUnattendedRead
                    ? self.savedPasswords.password(for: current) : nil)
                    .map { Credential(secret: $0, use: .saved) }
                let nextSSH = self.recoverySSH(for: current, previous: selection, ssh: ssh)
                if let nextRDP, !Self.needsSSHPassword(current.actual) || nextSSH != nil {
                    self.launch(selection: current, rdp: nextRDP, ssh: nextSSH,
                                certificateOverride: sameEndpoint ? certificateOverride : nil,
                                announcesRouteSwitch: current.route?.id != selection.route?.id,
                                automaticallyReopened: true)
                } else {
                    let name = current.name ?? "可达路线"
                    self.presentFailure(self.localFailure(current.actual, title: "路线需要重新认证",
                        detail: "“\(name)”可达，重试后输入这条路线的凭据。",
                        action: .retry, rdp: nil, ssh: nil, use: .typed(remember: true), selection: current))
                }
            } else if self.library.profile(id: id) != nil {
                self.presentFailure(failure)
                self.notifyReconnectFailed(failure)
            }
        }
    }

    /// Y10.
    private func notifyReconnectFailed(_ failure: SessionFailure) {
        AppNotifications.shared.post(.reconnectFailed, title: "“\(failure.profileName)”自动重连失败",
                                     body: "等了 \(ReconnectPolicy.recoverySeconds / 60) 分钟仍然连不上：\(failure.error.title)",
                                     replacing: failure.profileID)
    }

    private func recoverySSH(for current: SessionRouteSelection, previous: SessionRouteSelection,
                             ssh: Credential?) -> Credential? {
        guard Self.needsSSHPassword(current.actual) else { return nil }
        if current.actual.tunnel == previous.actual.tunnel, let ssh { return ssh }
        guard passwordUnlock.allowsUnattendedRead else { return nil }
        return savedPasswords.password(for: current, kind: .ssh).map { Credential(secret: $0, use: .saved) }
    }

    private func waitForReconnectTarget(_ previous: SessionRouteSelection, ssh: Credential?,
                                        until deadline: ContinuousClock.Instant) async -> SessionRouteSelection? {
        while canReuseCredentials(from: previous, ssh: ssh) {
            if previous.route == nil, !(await networkAvailability.wait(until: deadline)) { return nil }
            guard let profile = library.profile(id: previous.original.id) else { return nil }
            let remaining = ContinuousClock.now.duration(to: deadline)
            guard remaining > .zero else { return nil }
            let result: RouteResolver.Resolution
            let target = ReachabilityTarget.forProfile(previous.actual)
            if previous.route == nil, target.tcpEndpoint != nil {
                let probe = await target.probe(timeout: min(.seconds(2), remaining)) ?? .otherError
                if probe.isReachable { result = .selected(previous) }
                else if probe == .localNetworkDenied { result = .localNetworkDenied }
                else if probe == .cancelled { result = .cancelled }
                else { result = .noReachableRoute }
            } else {
                result = await RouteResolver.resolve(profile, recovering: previous) { target, timeout in
                    await target.probe(timeout: min(timeout, remaining)) ?? .otherError
                }
            }
            switch result {
            case .selected(let selection): return selection
            case .cancelled, .localNetworkDenied: return nil
            case .noReachableRoute: break
            }
            let pause = ContinuousClock.now.duration(to: deadline)
            guard pause > .zero else { return nil }
            do { try await Task.sleep(for: min(.seconds(2), pause)) } catch { return nil }
        }
        return nil
    }

    private func cancelReopen(_ profileID: UUID) {
        guard let task = reopenTasks.removeValue(forKey: profileID) else { return }
        task.cancel()
        removeWaitingSheet(for: profileID)
        reportStatus(nil, for: profileID)
    }

    private func removeWaitingSheet(for profileID: UUID) {
        queuedFailures.removeAll { $0.profileID == profileID && $0.reconnectDeadline != nil }
        if case let .failure(failure) = activeSheet, failure.profileID == profileID, failure.reconnectDeadline != nil {
            activeSheet = nil
        }
    }

    // MARK: Helpers

    private func setStatus(_ status: SessionStatus, profile: ConnectionProfile, selection: SessionRouteSelection,
                           session: any RDPSession) {
        sessions[profile.id] = LiveSession(session: session, profile: profile, selection: selection, status: status,
                                           remoteApp: remoteAppLaunches[profile.id], crop: cropLaunches[profile.id])
        reportStatus(status, for: profile.id)
    }

    private func updateStatus(_ status: SessionStatus, for profileID: UUID) {
        guard sessions[profileID] != nil else { return }
        sessions[profileID]?.status = status
        if status.isEstablished, let restart = qualityRestarts[profileID],
           restart.previousSessionID != sessions[profileID]?.id {
            qualityRestarts[profileID] = nil
        }
        if tunnelRecoveryTasks[profileID] == nil || status == .connected { reportStatus(status, for: profileID) }
    }

    private func reportStatus(_ status: SessionStatus?, for profileID: UUID) {
        guard statuses[profileID] != status else { return }
        statuses[profileID] = status
        statusStartedAt[profileID] = status == nil ? nil : Date()
        attempts.statusChanged(status, for: profileID)
        onStatusChange?(profileID, status)
    }

    private func localFailure(_ profile: ConnectionProfile, title: String, detail: String,
                              action: RecoveryAction, rdp: Credential?, ssh: Credential?,
                              use: PasswordUse, selection: SessionRouteSelection? = nil) -> SessionFailure {
        SessionFailure(profileID: profile.id, profileName: profile.name,
                       error: SessionError(code: -1, tag: nil, title: title, detail: detail, action: action),
                       logTail: [], logFileURL: nil, password: rdp?.secret, passwordUse: use,
                       sshPassword: ssh?.secret, sshPasswordUse: ssh?.use, launchSelection: selection)
    }

    private func presentFailure(_ failure: SessionFailure) {
        var failure = failure
        if isDocumentSession(failure.profileID) {
            endDocumentSession(failure.profileID)
            failure = SessionFailure(profileID: failure.profileID, profileName: failure.profileName,
                                     error: failure.error, logTail: [], logFileURL: nil, password: nil,
                                     documentClosed: true)
            NSApp.activate()
            openDeviceWindow?()
        }
        connectionTimings[failure.profileID] = nil
        qualityRestarts[failure.profileID] = nil
        if let scanID = remoteAppScanLaunchIDs[failure.profileID],
           remoteAppLaunches[failure.profileID]?.id == scanID {
            remoteAppScanFailures[failure.profileID] = SessionFailure(
                profileID: failure.profileID, profileName: failure.profileName, error: failure.error,
                logTail: [], logFileURL: nil, password: nil, launchSelection: failure.launchSelection)
            return
        }
        if activeSheet == nil {
            activeSheet = .failure(failure)
        } else {
            queuedFailures.append(failure)
        }
    }

    /// Deferred so a caller that closes one sheet and opens another in the same
    /// turn keeps the queued failure for later instead of having it overwritten.
    private func showNextQueuedFailure() {
        guard !queuedFailures.isEmpty else { return }
        Task { @MainActor [weak self] in
            guard let self, self.activeSheet == nil, !self.queuedFailures.isEmpty else { return }
            self.activeSheet = .failure(self.queuedFailures.removeFirst())
        }
    }

    /// The main screen in points plus its backing scale; `FreeRDPArgBuilder`
    /// turns this into `/size` pixels (and `/smart-sizing` for standard size).
    /// The usable area excludes the menu bar, the Dock and a window title bar,
    /// so a "match screen" session window fits inside the visible frame.
    static func currentScreenSize(on chosen: NSScreen? = nil) -> ScreenSize? {
        guard let screen = chosen ?? NSScreen.main ?? NSScreen.screens.first else { return nil }
        let content = NSWindow.contentRect(forFrameRect: screen.visibleFrame,
                                           styleMask: [.titled, .closable, .miniaturizable, .resizable])
        return ScreenSize(width: Int(content.width), height: Int(content.height),
                          scale: screen.backingScaleFactor,
                          fullWidth: Int(screen.frame.width), fullHeight: Int(screen.frame.height))
    }
}

extension NSScreen {
    /// Names the display across reconnects and restarts: the built-in screen, or an external
    /// one by vendor, model and serial number. (The display UUID needs ColorSync.)
    var displayKey: String? {
        guard let number = deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
        let display = CGDirectDisplayID(number.uint32Value)
        if CGDisplayIsBuiltin(display) != 0 { return "builtin" }
        return "\(CGDisplayVendorNumber(display))-\(CGDisplayModelNumber(display))-\(CGDisplaySerialNumber(display))"
    }
}

extension SessionCoordinator {
    static func connectedScreen(id: String) -> NSScreen? {
        NSScreen.screens.first { $0.displayKey == id }
    }

    func isDocumentSession(_ profileID: UUID) -> Bool { documentOrigins.contains(profileID) }

    func canSaveFileSession(_ profileID: UUID) -> Bool {
        !library.isReadOnly && library.fileSessions[profileID] != nil &&
            sessions[profileID]?.status.isEstablished == true
    }

    func saveFileSession(_ profileID: UUID) {
        guard canSaveFileSession(profileID), let snapshot = library.fileSessions[profileID] else { return }
        let alert = NSAlert()
        alert.messageText = "存为设备？"
        let name = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        name.stringValue = snapshot.name
        name.setAccessibilityLabel("显示名称")
        alert.accessoryView = name
        alert.addButton(withTitle: "保存")
        alert.addButton(withTitle: "取消")
        alert.window.initialFirstResponder = name
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn, canSaveFileSession(profileID),
              var profile = library.fileSessions[profileID] else { return }
        let entered = name.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if !entered.isEmpty { profile.name = entered }
        // Session-only launch arguments may contain private application data.
        profile.remoteApps = profile.remoteApps.map { app in
            var saved = app
            saved.arguments = ""
            return saved
        }
        profile.lastConnectedAt = Date()
        library.update(profile)
        library.keep(id: profileID)
        documentOrigins.remove(profileID)
        fileCredentialRoutes[profileID] = nil
        // Reconnects use the saved command without the document's private arguments.
        remoteAppLaunches[profileID]?.arguments = ""
    }

    func openFileConnections(_ requests: [RDPFileConnection]) {
        guard !requests.isEmpty else { return }
        let saved = library.snapshot.profiles
        // Match the real address of an active connection, not the primary address in its card.
        var remoteApps = sessions.values.filter { $0.remoteApp != nil && !$0.userRequestedStop }
            .map(\.profile)
        remoteApps += library.fileSessions.values.filter { profile in
            remoteAppLaunches[profile.id] != nil || pendingFileConnections.contains { $0.0 == profile.id && $0.1 != nil }
        }
        remoteApps.removeAll { remoteAppScanLaunchIDs[$0.id] != nil }
        for request in requests {
            if let app = request.app, let target = request.runningSession(in: remoteApps) {
                queuedFilePrograms.append(app, for: target)
                sendQueuedFilePrograms(for: target)
                continue
            }
            let profile = request.profile
            library.addFileSession(profile)
            documentOrigins.insert(profile.id)
            fileCredentialRoutes[profile.id] = request.credentialRoute(in: saved)
            pendingFileConnections.append((profile.id, request.app))
            if request.app != nil { remoteApps.append(profile) }
        }
        resumeFileConnections()
    }

    private func resumeFileConnections() {
        Task { @MainActor [weak self] in
            guard let self, self.activeSheet == nil else { return }
            if !self.deferredPasswords.isEmpty {
                self.presentPassword(self.deferredPasswords.removeFirst())
                return
            }
            guard self.fileLaunchInProgress == nil, !self.pendingFileConnections.isEmpty else { return }
            let (id, app) = self.pendingFileConnections.removeFirst()
            self.fileLaunchInProgress = id
            self.connect(id, remoteApp: app)
        }
    }

    private func completeFileStartup(_ profileID: UUID) {
        if fileLaunchInProgress == profileID {
            fileLaunchInProgress = nil
            resumeFileConnections()
        }
        sendQueuedFilePrograms(for: profileID)
    }

    private func presentPassword(_ request: PasswordRequest) {
        guard library.profile(id: request.profileID) != nil else {
            resumeFileConnections()
            return
        }
        guard activeSheet == nil else {
            deferredPasswords.append(request)
            return
        }
        if !request.mayRemember {
            NSApp.activate()
            openDeviceWindow?()
        }
        activeSheet = .password(request)
    }

    private func readDocumentPassword(for selection: SessionRouteSelection) async -> String? {
        let id = selection.original.id
        guard let source = fileCredentialRoutes[id], sameEndpoint(as: source),
              savedPasswords.hasPassword(for: source) else { return nil }
        let credentialID = source.original.id
        passwordUnlock.beginAttempt(credentialID)
        if passwordUnlock.needsVerification(for: credentialID) {
            await passwordUnlock.verify(for: credentialID, device: source.original.name)
        }
        guard !Task.isCancelled, fileCredentialRoutes[id] == source,
              sameEndpoint(as: selection), sameEndpoint(as: source),
              passwordUnlock.mayRead(for: credentialID) else { return nil }
        let password = await readStartupPassword(for: source)
        guard fileCredentialRoutes[id] == source,
              sameEndpoint(as: selection), sameEndpoint(as: source) else { return nil }
        return password
    }

    private func sendQueuedFilePrograms(for profileID: UUID) {
        guard fileProgramTasks[profileID] == nil, !queuedFilePrograms.isEmpty(for: profileID),
              let live = sessions[profileID], live.status.isEstablished, !live.userRequestedStop else { return }
        let sessionID = live.id
        fileProgramTasks[profileID] = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { self.fileProgramTasks[profileID] = nil } }
            var deadline = ContinuousClock.now + .seconds(15)
            // A reconnect pauses the queue. The reconnected event starts draining it again.
            while !Task.isCancelled, let live = self.sessions[profileID], live.id == sessionID,
                  live.status.isEstablished, !live.userRequestedStop,
                  let app = self.queuedFilePrograms.first(for: profileID) {
                let remaining = ContinuousClock.now.duration(to: deadline)
                guard remaining > .zero else {
                    _ = self.queuedFilePrograms.removeFirst(for: profileID)
                    self.noticeDocumentProgramFailure()
                    deadline = ContinuousClock.now + .seconds(15)
                    continue
                }
                if let control = self.remoteAppControl(for: profileID) {
                    do {
                        try await control.send(RDPFileConnection.executeCommand(for: app), timeout: min(.seconds(7), remaining))
                        guard !Task.isCancelled else { return }
                        _ = self.queuedFilePrograms.removeFirst(for: profileID)
                        self.bringToFront(profileID)
                        deadline = ContinuousClock.now + .seconds(15)
                        continue
                    } catch EngineControlError.remoteAppNotReady {
                        // This reply guarantees the engine did not send the request to Windows.
                    } catch {
                        guard !Task.isCancelled else { return }
                        _ = self.queuedFilePrograms.removeFirst(for: profileID)
                        self.noticeDocumentProgramFailure()
                        deadline = ContinuousClock.now + .seconds(15)
                        continue
                    }
                }
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            }
        }
    }

    private func noticeDocumentProgramFailure() {
        library.storageMessage = "无法在当前会话中打开远程程序。"
        NSApp.activate()
        openDeviceWindow?()
    }

    private func cancelFilePrograms(for profileID: UUID) {
        fileProgramTasks.removeValue(forKey: profileID)?.cancel()
        queuedFilePrograms.clear(for: profileID)
    }

    private func endDocumentSession(_ profileID: UUID) {
        guard documentOrigins.remove(profileID) != nil else { return }
        cancelFilePrograms(for: profileID)
        library.discardFileSession(profileID)
        fileCredentialRoutes[profileID] = nil
        remoteAppLaunches[profileID] = nil
        remoteAppLaunchFailures[profileID] = nil
        connectionTimings[profileID] = nil
        pendingFileConnections.removeAll { $0.0 == profileID }
        deferredPasswords.removeAll { $0.profileID == profileID }
        completeFileStartup(profileID)
    }

    func discardPendingFileConnections() {
        for (id, _) in pendingFileConnections { endDocumentSession(id) }
        if let id = fileLaunchInProgress, sessions[id] == nil { disconnect(id) }
    }
}
