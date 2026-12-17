import AppKit
import Foundation
import SoleilCore
import Observation

/// What remote management needs from the rest of the app.
struct RemoteHostEnvironment {
    var profile: @MainActor (UUID) -> ConnectionProfile?
    /// The running session's ControlMaster socket, if it has one.
    var sharedControlPath: @MainActor (UUID) -> String?
    var savedPasswords: SavedPasswords
    /// Whether a saved password may be read now (Touch ID when that is on).
    var unlockSavedPassword: @MainActor (_ profileID: UUID, _ device: String, _ unattended: Bool) async -> Bool
        = { _, _, _ in true }
    var updateProfile: @MainActor (ConnectionProfile) -> Void
    var hasSession: @MainActor (UUID) -> Bool
    var activeTransfers: @MainActor (UUID) -> Int
    var cancelTransfers: @MainActor (UUID) -> Void
    var connect: @MainActor (UUID) -> Void
    var disconnect: @MainActor (UUID) -> Void
    var refreshReachability: @MainActor () -> Void
    var infoStore = RemoteHostStore.hostInfo
    var tuningStore = RemoteHostStore.serverTuning
    /// Backups of the RemoteApp allow list switch.
    var allowListStore = RemoteHostStore.remoteAppAllowList
}

/// A menu choice that needs a confirmation in the device's host window.
enum RemoteHostRequest: Equatable, Identifiable {
    case power(RemotePowerAction)
    case restartService

    var id: String {
        switch self {
        case .power(let action): return "power-" + action.rawValue
        case .restartService: return "restart-service"
        }
    }
}

enum RemoteHostError: Error, Equatable {
    case notConfigured
    /// The login form is showing; the operation runs again after the password.
    case needsPassword
    case login(SSHTunnelFailure)
    /// The SSH settings changed while logging in.
    case changed
    case cancelled
    case command(RemoteCommandError)
    case unknownSystem
    /// A local problem (private directory, askpass socket).
    case setup(String)
}

/// Remote management of one device's SSH server: host info, power, rescue and screen sharing.
/// Commands go over the session's ControlMaster when it is up, else over a login of its own
/// (`SSHControlMaster`) with the tunnel's auth settings; a password only goes through askpass.
@Observable
@MainActor
final class RemoteHostModel {
    enum Login: Equatable {
        case idle
        case connecting
        case needsPassword(message: String?)
        case ready
        case failed(title: String, detail: String)
    }

    enum Channel: Equatable {
        case sessionTunnel, ownLogin
    }

    enum Operation: Equatable {
        case refresh
        case power(RemotePowerAction, reconnect: Bool)
        case serviceStatus
        case restartService
        case screenSharing
        case enableScreenSharing
        /// Adds this public key to the server's `authorized_keys`.
        case installKey(String)
        /// Server-side picture settings.
        case readTuning
        case applyTuning([ServerTuning.Change])
        case restoreTuning
        /// The RemoteApp allow list switch; AD3: the Start menu programs.
        case readAllowList
        case setRemoteAppAllowList(Bool)
        case restoreAllowList
        case listStartApps
    }

    enum KeyInstall: Equatable {
        case idle
        case running
        case installed(alreadyPresent: Bool)
        /// Windows OpenSSH refused the automatic install (the reason); the key can go in by hand.
        case windows(String)
        case failed(String)

        var isWindowsManual: Bool {
            if case .windows = self { return true }
            return false
        }
    }

    enum Activity: Equatable {
        case running(String)
        /// A bounded wait the user can cancel.
        case waiting(String, until: Date)

        var text: String {
            switch self {
            case .running(let text), .waiting(let text, _): return text
            }
        }
    }

    struct Notice: Equatable, Identifiable {
        let id = UUID()
        var title: String
        var detail = ""
        var isError = false
        /// A sudoers line or similar the user may copy.
        var example: String?
        var offersEnablingScreenSharing = false
    }

    private struct ControlChannel {
        let path: String
        let host: String
        let kind: Channel
    }

    let profileID: UUID
    private(set) var login: Login = .idle
    private(set) var channel: Channel?
    private(set) var info: HostInfo?
    private(set) var isRefreshing = false
    /// The SSH server did not answer the last refresh; `info` is the cached copy.
    private(set) var isOffline = false
    private(set) var refreshError: String?
    private(set) var serviceStatus: RDPServiceRescue.Status?
    private(set) var serviceStatusAt: Date?
    /// The local end of the screen sharing forward while it is open.
    private(set) var screenSharingPort: Int?
    var activity: Activity?
    private(set) var keyInstall: KeyInstall = .idle
    private(set) var tuning: ServerTuning.Reading?
    /// The values before Soleil changed them, for this SSH server.
    private(set) var tuningBackup: ServerTuning.Backup?
    /// The login form asks for a password only to install a key (automatic login failed); it is not saved.
    private(set) var passwordIsOneTime = false
    /// A saved SSH password exists but identity was not verified; the form offers it again.
    private(set) var savedPasswordLocked = false
    var notice: Notice?
    var pendingRequest: RemoteHostRequest?
    /// AD2 / AD3, set in `RemoteAppHostOperations.swift`.
    var allowList: RemoteAppAllowList.Reading?
    var allowListBackup: RemoteAppAllowList.Backup?
    var startApps: RemoteAppCatalog.Listing?
    var showsRequestedStartApps = false
    var rememberPassword = true
    var reconnectAfterRestart = true
    var isWindowOpen = false {
        didSet { if oldValue != isWindowOpen { windowChanged() } }
    }

    let environment: RemoteHostEnvironment
    private var master: SSHControlMaster?
    private var masterRoute: SFTPRouteBinding?
    private var isOpeningMaster = false
    private var pendingOperation: Operation?
    private var work: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?
    private var refreshTimer: Task<Void, Never>?
    private var idleStop: Task<Void, Never>?
    private var forwardWatcher: Task<Void, Never>?
    private var observedRoute: SFTPRouteBinding?
    /// While installing a key, a refused automatic login asks for a password once.
    private var allowsPasswordFallback = false

    init(profileID: UUID, environment: RemoteHostEnvironment) {
        self.profileID = profileID
        self.environment = environment
        let profile = environment.profile(profileID)
        observedRoute = profile.flatMap(SFTPRouteBinding.init)
        if let profile, let cached = environment.infoStore.load(CachedHostInfo.self, for: profileID),
           cached.server == profile.tunnel.summary {
            info = cached.info
        }
        loadTuningBackup()
        loadAllowListBackup()
        observeProfile()
    }

    var profile: ConnectionProfile? { environment.profile(profileID) }

    var isBusy: Bool { work != nil }

    /// The system for menus: chosen, detected, or what the last host info said.
    var system: RemoteSystem? { profile?.remoteSystem ?? info?.system }

    var runningMaster: SSHControlMaster? { master?.isRunning == true ? master : nil }

    // MARK: Operations

    func perform(_ operation: Operation) {
        if operation == .refresh {
            startRefresh()
            return
        }
        guard work == nil else {
            notice = Notice(title: "上一个操作还没有完成", detail: activity?.text ?? "")
            return
        }
        notice = nil
        work = Task { [weak self] in
            await self?.execute(operation)
            self?.work = nil
            self?.workFinished()
        }
    }

    /// Stops a running wait (restart, service recovery) or operation.
    func cancelActivity() {
        work?.cancel()
    }

    func submitPassword(_ password: String) {
        guard case .needsPassword = login, !isOpeningMaster else { return }
        let operation = pendingOperation ?? .refresh
        pendingOperation = nil
        Task { [weak self] in
            guard let self else { return }
            do throws(RemoteHostError) {
                _ = try await self.controlChannel(password: password)
            } catch {
                if error == .needsPassword { self.pendingOperation = operation }
                return
            }
            self.perform(operation)
            if operation != .refresh, self.info == nil { self.perform(.refresh) }
        }
    }

    /// "使用已保存的密码" after a cancelled Touch ID prompt.
    func retrySavedPassword() {
        guard case .needsPassword = login, !isOpeningMaster else { return }
        let operation = pendingOperation ?? .refresh
        pendingOperation = nil
        Task { [weak self] in
            guard let self else { return }
            do throws(RemoteHostError) {
                _ = try await self.controlChannel()
            } catch {
                if error == .needsPassword { self.pendingOperation = operation }
                return
            }
            self.perform(operation)
            if operation != .refresh, self.info == nil { self.perform(.refresh) }
        }
    }

    func cancelLogin() {
        pendingOperation = nil
        passwordIsOneTime = false
        if case .needsPassword = login { login = .idle }
    }

    private func execute(_ operation: Operation, unattended: Bool = false) async {
        do {
            switch operation {
            case .refresh: await refreshInfo(unattended: unattended)
            case let .power(action, reconnect): try await power(action, reconnect: reconnect)
            case .serviceStatus: try await checkService()
            case .restartService: try await restartService()
            case .screenSharing: try await openScreenSharing()
            case .enableScreenSharing: try await enableScreenSharing()
            case .installKey(let publicKey): try await installKey(publicKey)
            case .readTuning: try await readTuning()
            case .applyTuning(let changes): try await applyTuning(changes)
            case .restoreTuning: try await restoreTuning()
            case .readAllowList: try await readAllowList()
            case .setRemoteAppAllowList(let allowed): try await setRemoteAppAllowList(allowed)
            case .restoreAllowList: try await restoreAllowList()
            case .listStartApps: try await listStartApps()
            }
        } catch {
            report(error, for: operation)
            if case .installKey = operation {
                switch error {
                case .needsPassword, .cancelled: keyInstall = .idle
                default: keyInstall = .failed(notice.map { $0.detail.isEmpty ? $0.title : $0.detail } ?? "没有装上公钥。")
                }
            }
        }
        if case .running = activity { activity = nil }
    }

    private func report(_ error: RemoteHostError, for operation: Operation) {
        switch error {
        case .needsPassword:
            pendingOperation = operation
        case .cancelled, .changed:
            break
        case .notConfigured:
            notice = Notice(title: "没有设置 SSH 服务器", detail: "在“编辑连接”的 SSH 页填写 SSH 服务器后才能管理这台电脑。",
                            isError: true)
        case .login(let failure):
            if failure.meansUnreachable { isOffline = true }
            notice = Notice(title: failure.title, detail: failure.detail, isError: true)
        case .command(let failure):
            if case .connectionFailed = failure { isOffline = true }
            if case .timedOut = failure { isOffline = true }
            notice = Notice(title: "远程命令没有完成", detail: failure.message, isError: true)
        case .setup(let reason):
            notice = Notice(title: "无法准备 SSH 登录", detail: reason, isError: true)
        case .unknownSystem:
            notice = Notice(title: "认不出远程系统",
                            detail: "无法识别远程系统，请在“SSH 与运维”中手动选择。",
                            isError: true)
        }
    }

    // MARK: Host info

    private func startRefresh(unattended: Bool = false) {
        guard refreshTask == nil else { return }
        refreshTask = Task { [weak self] in
            await self?.execute(.refresh, unattended: unattended)
            self?.refreshTask = nil
        }
    }

    private func refreshInfo(unattended: Bool) async {
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            let system = try await remoteSystem(unattended: unattended)
            let output = try await run(HostInfoScript.script(for: system), timeout: .seconds(30), unattended: unattended)
            guard let parsed = HostInfoScript.parse(output.text) else {
                refreshError = "远程没有返回主机信息（退出码 \(output.status)）。"
                return
            }
            info = parsed
            isOffline = false
            refreshError = nil
            if let profile {
                try? environment.infoStore.save(CachedHostInfo(server: profile.tunnel.summary, info: parsed),
                                                for: profileID)
                if profile.remote.system == nil, profile.remoteSystem != parsed.system { record(parsed.system) }
            }
            if tuning == nil, tuningTarget != nil { _ = try? await readTuning(quiet: true, unattended: unattended) }
        } catch {
            switch error {
            case .needsPassword:
                pendingOperation = .refresh
            case .login(let failure):
                isOffline = failure.meansUnreachable
                refreshError = failure.meansUnreachable ? nil : failure.detail
            case .command(let failure):
                switch failure {
                case .connectionFailed, .timedOut: isOffline = true
                default: refreshError = failure.message
                }
            case .cancelled, .changed:
                break
            default:
                report(error, for: .refresh)
            }
        }
    }

    /// The chosen or detected system, else `uname -s`, else the PowerShell probe.
    func remoteSystem(unattended: Bool = false) async throws(RemoteHostError) -> RemoteSystem {
        guard let profile else { throw .notConfigured }
        if let known = profile.remoteSystem { return known }
        let posix = try await run(RemoteSystemProbe.posix, timeout: .seconds(15), unattended: unattended)
        var found = RemoteSystemProbe.system(fromPosix: posix)
        if found == nil {
            let windows = try await run(RemoteSystemProbe.windows, timeout: .seconds(20), unattended: unattended)
            if RemoteSystemProbe.isWindows(windows) { found = .windows }
        }
        guard let found else { throw .unknownSystem }
        record(found)
        return found
    }

    private func record(_ system: RemoteSystem) {
        guard var current = profile, current.remote.detectedSystem != system
                || current.remote.detectedFor != current.tunnel.summary else { return }
        current.recordDetectedSystem(system, for: current.tunnel.summary)
        environment.updateProfile(current)
    }

    // MARK: Power

    private func power(_ action: RemotePowerAction, reconnect: Bool) async throws(RemoteHostError) {
        guard let profile else { throw .notConfigured }
        activity = .running(action.progressTitle + "…")
        let system = try await remoteSystem()
        guard action.isAvailable(on: system) else {
            notice = Notice(title: "\(system.title) 不支持“\(action.title)”", isError: true)
            return
        }
        let channel = try await controlChannel()
        if action.disconnects { environment.cancelTransfers(profileID) }
        let outcome: RemotePowerOutcome
        do {
            let output = try await RemoteCommandRunner.run(action.script(for: system), overControlSocket: channel.path,
                                                           host: channel.host, timeout: .seconds(25))
            outcome = .from(output: output)
        } catch {
            outcome = .from(error: error)
        }
        switch outcome {
        case .sent, .connectionClosed:
            if action.disconnects {
                // A manual disconnect also stops automatic reconnection racing the shutdown.
                if environment.hasSession(profileID) { environment.disconnect(profileID) }
                stopMaster()
                isOffline = true
                scheduleReachabilityRefresh()
            }
            notice = Notice(title: Self.sentTitle(action, name: profile.name))
            if action == .restart, reconnect { await waitForRestart(of: profile) }
        case .needsAdministrator:
            notice = Notice(title: "远程需要管理员权限",
                            detail: "请用管理员账户在远程电脑上操作，或请管理员为此操作授权。",
                            isError: true,
                            example: action.sudoersExample(system: system, user: profile.tunnel.serverUsername))
        case .unsupported:
            notice = Notice(title: "\(system.title) 不支持“\(action.title)”", isError: true)
        case .failed(let detail):
            notice = Notice(title: "\(action.title)没有成功", detail: detail, isError: true)
        }
    }

    private static func sentTitle(_ action: RemotePowerAction, name: String) -> String {
        switch action {
        case .displaySleep: return "已关闭 \(name) 的显示器"
        case .sleep: return "\(name) 正在进入睡眠"
        case .restart: return "\(name) 正在重启"
        case .shutdown: return "\(name) 正在关机"
        }
    }

    /// Waits for the device to go down and come back (B's endpoint), then 20 s, then connects.
    private func waitForRestart(of profile: ConnectionProfile) async {
        let target = ReachabilityTarget.forProfile(profile)
        guard target.tcpEndpoint != nil else {
            notice = Notice(title: "\(profile.name) 正在重启", detail: "经跳板机的设备不能检测是否重新上线，请稍后手动连接。")
            return
        }
        let deadline = Date().addingTimeInterval(600)
        let downDeadline = Date().addingTimeInterval(180)
        activity = .waiting("等待 \(profile.name) 重启完成…", until: deadline)
        defer { activity = nil }
        var wentDown = false
        while Date() < deadline {
            // RDP targets wait for the RDP server: a forwarder or TUN proxy would accept throughout.
            let result = await target.probe(timeout: .seconds(2)) ?? .otherError
            if Task.isCancelled { return }
            if !result.isReachable, result != .localNetworkDenied {
                wentDown = true
            } else if result.isReachable, wentDown {
                activity = .waiting("\(profile.name) 已重新上线，20 秒后连接…", until: Date().addingTimeInterval(20))
                try? await Task.sleep(for: .seconds(20))
                if Task.isCancelled { return }
                environment.refreshReachability()
                if !environment.hasSession(profileID) { environment.connect(profileID) }
                notice = Notice(title: "\(profile.name) 已重启完成")
                AppNotifications.shared.post(.restartReconnected, title: "“\(profile.name)”已重启完成",
                                             body: "已经重新上线，正在重新连接。", replacing: profileID)
                return
            } else if !wentDown, Date() > downDeadline {
                notice = Notice(title: "\(profile.name) 没有重启",
                                detail: "3 分钟内一直能连上它。可能有 App 阻止了退出，请在远程桌面里查看。", isError: true)
                return
            }
            try? await Task.sleep(for: .seconds(3))
            if Task.isCancelled { return }
        }
        notice = Notice(title: "等了 10 分钟，\(profile.name) 还没有重新上线", isError: true)
    }

    private func scheduleReachabilityRefresh() {
        Task { [environment] in
            try? await Task.sleep(for: .seconds(8))
            environment.refreshReachability()
        }
    }

    // MARK: Rescue

    private func serviceContext() async throws(RemoteHostError) -> (ConnectionProfile, RemoteSystem, String) {
        guard let profile else { throw .notConfigured }
        let system = try await remoteSystem()
        return (profile, system, RDPServiceRescue.processName(for: profile, system: system))
    }

    private func checkService() async throws(RemoteHostError) {
        activity = .running("正在检查远程桌面服务…")
        let (profile, system, name) = try await serviceContext()
        let (script, input) = RDPServiceRescue.status(system: system, processName: name, port: profile.port)
        let output = try await run(script, input: input, timeout: .seconds(20))
        guard let status = RDPServiceRescue.parseStatus(output.text) else {
            notice = Notice(title: "远程没有返回服务状态", detail: output.stderr.last ?? "", isError: true)
            return
        }
        serviceStatus = status
        serviceStatusAt = Date()
        isOffline = false
    }

    private func restartService() async throws(RemoteHostError) {
        activity = .running("正在重启远程桌面服务…")
        let (profile, system, name) = try await serviceContext()
        guard let (script, input) = RDPServiceRescue.restart(system: system, processName: name,
                                                             method: profile.remote.serviceRestart) else {
            notice = Notice(title: "请先填写重启命令", detail: "在编辑器的“SSH 与运维”页填写“自定义命令”，或改用其他重启方式。",
                            isError: true)
            return
        }
        let output = try await run(script, input: input, timeout: .seconds(45))
        switch RDPServiceRescue.parseRestart(output) {
        case .restarted:
            await waitForService(of: profile, system: system)
        case .needsAdministrator:
            let detail = system == .windows
                ? "请用管理员账户登录后重试。"
                : "需要在远程配置免密 sudo。"
            let example = system == .linux
                ? "\(profile.tunnel.serverUsername.isEmpty ? "<用户名>" : profile.tunnel.serverUsername) ALL=(root) NOPASSWD: /usr/bin/systemctl restart \(name)"
                : nil
            notice = Notice(title: "远程需要管理员权限", detail: detail, isError: true, example: example)
        case .notFound:
            notice = Notice(title: "没有找到要重启的 App",
                            detail: "远程没有运行 \(name)，应用程序文件夹里也没有找到它。可在“SSH 与运维”中修改重启方式。",
                            isError: true)
        case .failed(let detail):
            notice = Notice(title: "重启远程桌面服务没有成功", detail: detail, isError: true)
        }
    }

    /// Checks the RDP port every second for up to 30 seconds, then connects.
    private func waitForService(of profile: ConnectionProfile, system: RemoteSystem) async {
        let deadline = Date().addingTimeInterval(30)
        activity = .waiting("等待远程桌面服务恢复…", until: deadline)
        defer { activity = nil }
        let (check, input) = RDPServiceRescue.listening(system: system, port: profile.port)
        while Date() < deadline {
            if let output = try? await run(check, input: input, timeout: .seconds(8)),
               RDPServiceRescue.parseStatus(output.text)?.listening == true {
                serviceStatus = nil
                notice = Notice(title: "远程桌面服务已恢复")
                environment.refreshReachability()
                if !environment.hasSession(profileID) { environment.connect(profileID) }
                return
            }
            if Task.isCancelled { return }
            try? await Task.sleep(for: .seconds(1))
            if Task.isCancelled { return }
        }
        notice = Notice(title: "30 秒内远程桌面端口没有恢复",
                        detail: "服务可能仍在启动。", isError: true)
    }

    // MARK: Screen sharing (Z2, macOS)

    private func openScreenSharing() async throws(RemoteHostError) {
        guard let profile else { throw .notConfigured }
        activity = .running("正在检查屏幕共享…")
        let system = try await remoteSystem()
        guard system == .macOS else {
            notice = Notice(title: "屏幕共享只适用于 macOS 主机", isError: true)
            return
        }
        let (check, input) = RDPServiceRescue.listening(system: .macOS, port: RDPServiceRescue.screenSharingPort)
        let output = try await run(check, input: input, timeout: .seconds(15))
        guard RDPServiceRescue.parseStatus(output.text)?.listening == true else {
            notice = Notice(title: "\(profile.name) 没有打开屏幕共享",
                            detail: "在远程 Mac 的“系统设置 › 通用 › 共享”里打开“屏幕共享”。",
                            isError: true, offersEnablingScreenSharing: true)
            return
        }
        guard profile.tunnel.enabled || profile.tunnel.hasJumpHosts else {
            open(RDPServiceRescue.screenSharingURL(host: profile.tunnel.serverHost))
            return
        }
        if screenSharingPort == nil || runningMaster == nil {
            let channel = try await controlChannel(preferOwn: true)
            let port = RDPServiceRescue.localScreenSharingPort(for: profileID)
            do {
                let result = try await RemoteCommandRunner.run(
                    arguments: RDPServiceRescue.forwardArguments(controlPath: channel.path, host: channel.host,
                                                                 localPort: port),
                    timeout: .seconds(10))
                guard result.succeeded else {
                    notice = Notice(title: "屏幕共享隧道没有建立", detail: result.stderr.last ?? "", isError: true)
                    return
                }
            } catch {
                if case .connectionFailed(let stderr) = error {
                    let busy = stderr.contains { $0.localizedCaseInsensitiveContains("forwarding") }
                    notice = Notice(title: "屏幕共享隧道没有建立",
                                    detail: busy ? "本机端口 \(port) 可能被其他程序占用。" : (stderr.last ?? error.message),
                                    isError: true)
                    return
                }
                throw .command(error)
            }
            screenSharingPort = port
            watchForward(port: port)
        }
        if let screenSharingPort {
            open(RDPServiceRescue.screenSharingURL(host: "127.0.0.1", port: screenSharingPort))
        }
    }

    private func enableScreenSharing() async throws(RemoteHostError) {
        activity = .running("正在打开屏幕共享…")
        let output = try await run(RDPServiceRescue.enableScreenSharing, timeout: .seconds(20))
        if output.text.contains("needs-admin") {
            notice = Notice(title: "远程需要管理员权限",
                            detail: "请在远程 Mac 的“系统设置 › 通用 › 共享”里打开“屏幕共享”。",
                            isError: true,
                            example: "\(profile?.tunnel.serverUsername ?? "<用户名>") ALL=(root) NOPASSWD: /bin/launchctl")
            return
        }
        try? await Task.sleep(for: .seconds(2))
        try await openScreenSharing()
    }

    // MARK: Key login (Q)

    private func installKey(_ publicKey: String) async throws(RemoteHostError) {
        keyInstall = .running
        activity = .running("正在把公钥加到 SSH 服务器…")
        allowsPasswordFallback = true
        defer { allowsPasswordFallback = false }
        let system = try await remoteSystem()
        let isWindows = system == .windows
        let output = try await run(isWindows ? SSHKeySetup.windowsInstallScript : SSHKeySetup.installScript,
                                   input: Data((publicKey + "\n").utf8), timeout: .seconds(30))
        switch SSHKeySetup.installOutcome(output) {
        case .added: keyInstall = .installed(alreadyPresent: false)
        case .alreadyPresent: keyInstall = .installed(alreadyPresent: true)
        case .failed(let detail): keyInstall = isWindows ? .windows(detail) : .failed(detail)
        }
    }

    // MARK: Server picture settings (AE)

    /// Windows registry or ProRDP's preferences, when the RDP server is the SSH server.
    var tuningTarget: ServerTuning.Target? {
        guard let profile, RDPServiceRescue.applies(to: profile), let system else { return nil }
        switch system {
        case .windows: return .windows
        case .macOS: return RDPServiceRescue.processName(for: profile, system: .macOS).hasPrefix("ProRDP") ? .proRDP : nil
        case .linux: return nil
        }
    }

    private func loadTuningBackup() {
        guard let profile, let backup = environment.tuningStore.load(ServerTuning.Backup.self, for: profileID),
              backup.server == profile.tunnel.summary else {
            tuningBackup = nil
            return
        }
        tuningBackup = backup
    }

    @discardableResult
    private func readTuning(quiet: Bool = false, unattended: Bool = false) async throws(RemoteHostError) -> ServerTuning.Reading? {
        guard let profile else { throw .notConfigured }
        if !quiet { activity = .running("正在读取服务端画质设置…") }
        let system = try await remoteSystem(unattended: unattended)
        guard let target = tuningTarget else {
            tuning = nil
            return nil
        }
        let output: RemoteCommandOutput
        switch target {
        case .windows:
            output = try await run(ServerTuning.windowsRead, timeout: .seconds(30), unattended: unattended)
        case .proRDP:
            let (script, input) = ServerTuning.proRDPRead(processName: RDPServiceRescue.processName(for: profile, system: system))
            output = try await run(script, input: input, timeout: .seconds(20), unattended: unattended)
        }
        guard let reading = ServerTuning.parseReading(output.text, target: target) else {
            tuning = nil
            if !quiet { notice = Notice(title: "读取画质设置失败", detail: "", isError: true) }
            return nil
        }
        tuning = reading
        return reading
    }

    private func applyTuning(_ confirmed: [ServerTuning.Change]) async throws(RemoteHostError) {
        guard let profile, let displayed = tuning else { throw .notConfigured }
        activity = .running("正在应用画质设置…")
        guard let reading = try await readTuning(quiet: true) else {
            notice = Notice(title: "读取画质设置失败", detail: "", isError: true)
            return
        }
        guard reading.isAdministrator else {
            notice = Notice(title: "需要管理员账户", detail: "", isError: true)
            return
        }
        let selections = Dictionary(uniqueKeysWithValues: confirmed.map { ($0.id, $0.selection) })
        let changes = ServerTuning.changes(for: reading, selections: selections)
        guard displayed.target == reading.target, displayed.domain == reading.domain, changes == confirmed else {
            notice = Notice(title: "画质设置已变化", detail: "请确认当前值后再应用。", isError: true)
            return
        }
        guard !changes.isEmpty else { return }
        let previous = tuningBackup
        if let previous, !previous.applies(to: reading) {
            notice = Notice(title: "现有备份属于另一套画质设置", detail: "", isError: true)
            return
        }
        do {
            tuningBackup = try ServerTuning.saveBackup(for: changes, reading: reading,
                                                       server: profile.tunnel.summary, previous: previous,
                                                       store: environment.tuningStore, profileID: profileID)
        } catch {
            notice = Notice(title: "无法保存画质设置备份", detail: "", isError: true)
            return
        }
        switch try await writeTuning(changes, target: reading.target, domain: reading.domain) {
        case .written:
            notice = Notice(title: "已应用 \(changes.count) 项画质设置", detail: Self.effects(changes.map(\.item)))
        case .needsAdministrator:
            dropBackup(ifNew: previous)
            notice = Notice(title: "需要管理员账户", detail: "", isError: true)
        case .failed:
            notice = Notice(title: "画质设置应用失败", detail: "可以恢复修改前的设置。", isError: true)
        }
        _ = try? await readTuning(quiet: true)
    }

    private func restoreTuning() async throws(RemoteHostError) {
        guard let backup = tuningBackup else { return }
        activity = .running("正在恢复画质设置…")
        guard let reading = try await readTuning(quiet: true), backup.applies(to: reading) else {
            notice = Notice(title: "无法读取备份对应的画质设置", detail: "", isError: true)
            return
        }
        guard reading.isAdministrator else {
            notice = Notice(title: "需要管理员账户", detail: "", isError: true)
            return
        }
        let changes = ServerTuning.restoreChanges(backup, reading: reading)
        let outcome = try await writeTuning(changes, target: backup.target, domain: backup.domain,
                                            removeEmptyPolicyKey: backup.createdPolicyKey)
        switch outcome {
        case .written:
            environment.tuningStore.remove(for: profileID)
            tuningBackup = nil
            notice = Notice(title: "已恢复修改前的设置", detail: Self.effects(changes.map(\.item)))
        case .needsAdministrator:
            notice = Notice(title: "需要管理员账户", detail: "", isError: true)
        case .failed:
            notice = Notice(title: "恢复画质设置失败", detail: "", isError: true)
        }
        _ = try? await readTuning(quiet: true)
    }

    private func writeTuning(_ changes: [ServerTuning.Change], target: ServerTuning.Target,
                             domain: String?, removeEmptyPolicyKey: Bool = false)
        async throws(RemoteHostError) -> ServerTuning.WriteOutcome {
        let writes = changes.map { (item: $0.item, value: $0.value) }
        switch target {
        case .windows:
            guard let script = ServerTuning.windowsWrite(writes, removeEmptyPolicyKey: removeEmptyPolicyKey) else {
                return .failed("没有可写的值")
            }
            return ServerTuning.writeOutcome(try await run(script, timeout: .seconds(30)))
        case .proRDP:
            guard let domain, let write = ServerTuning.proRDPWrite(domain: domain, changes: writes) else {
                return .failed("不知道 ProRDP 的偏好设置位置")
            }
            return ServerTuning.writeOutcome(try await run(write.0, input: write.1, timeout: .seconds(20)))
        }
    }

    private func dropBackup(ifNew previous: ServerTuning.Backup?) {
        if let previous {
            try? environment.tuningStore.save(previous, for: profileID)
            tuningBackup = previous
        } else {
            environment.tuningStore.remove(for: profileID)
            tuningBackup = nil
        }
    }

    private static func effects(_ items: [ServerTuning.Item]) -> String {
        Array(Set(items.map(\.effect))).sorted().joined(separator: "；") + "。"
    }

    func resetKeyInstall() {
        if keyInstall == .running { work?.cancel() }
        keyInstall = .idle
        if passwordIsOneTime { cancelLogin() }
    }

    func closeScreenSharing() {
        guard let port = screenSharingPort else { return }
        screenSharingPort = nil
        forwardWatcher?.cancel()
        forwardWatcher = nil
        if let master = runningMaster {
            let arguments = RDPServiceRescue.forwardArguments(controlPath: master.controlPath, host: master.host,
                                                              localPort: port, cancel: true)
            Task { _ = try? await RemoteCommandRunner.run(arguments: arguments, timeout: .seconds(5)) }
        }
        if !isWindowOpen { scheduleIdleStop() }
    }

    /// Closes the forward after two hours without a connection to it.
    private func watchForward(port: Int) {
        forwardWatcher?.cancel()
        forwardWatcher = Task { [weak self] in
            var lastUsed = Date()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard !Task.isCancelled, let self, self.screenSharingPort == port else { return }
                if await LocalPortActivity.hasConnections(port: port) { lastUsed = Date() }
                if Date().timeIntervalSince(lastUsed) >= 2 * 3600 {
                    self.closeScreenSharing()
                    return
                }
            }
        }
    }

    private func open(_ url: URL?) {
        guard let url else { return }
        NSWorkspace.shared.open(url)
    }

    // MARK: Channel

    /// Runs `script` over the session's login or this model's own one.
    func run(_ script: RemoteScript, input: Data? = nil, timeout: Duration = .seconds(20),
             outputLimit: Int = RemoteCommandRunner.defaultOutputLimit, unattended: Bool = false)
        async throws(RemoteHostError) -> RemoteCommandOutput {
        let channel = try await controlChannel(unattended: unattended)
        do {
            return try await RemoteCommandRunner.run(script, overControlSocket: channel.path, host: channel.host,
                                                     input: input, timeout: timeout, outputLimit: outputLimit)
        } catch {
            // The session may have ended between choosing its socket and using it.
            if case .connectionFailed = error, channel.kind == .sessionTunnel,
               environment.sharedControlPath(profileID) == nil {
                let own = try await controlChannel(preferOwn: true, unattended: unattended)
                do {
                    return try await RemoteCommandRunner.run(script, overControlSocket: own.path, host: own.host,
                                                             input: input, timeout: timeout,
                                                             outputLimit: outputLimit)
                } catch {
                    throw .command(error)
                }
            }
            if case .cancelled = error { throw .cancelled }
            throw .command(error)
        }
    }

    /// The ControlMaster commands of this device use (the session's login or this model's
    /// own), logging in first when needed. Long-running scripts (`RemoteLineStream`) ride on it.
    /// `preferOwn`: this model's own login even while a session runs, for streams that should
    /// outlive the session (Mac program streams).
    func controlSocket(preferOwn: Bool = false) async throws(RemoteHostError) -> (path: String, host: String) {
        let channel = try await controlChannel(preferOwn: preferOwn)
        return (channel.path, channel.host)
    }

    private func controlChannel(password typed: String? = nil, preferOwn: Bool = false,
                                unattended: Bool = false)
        async throws(RemoteHostError) -> ControlChannel {
        guard let profile, let route = SFTPRouteBinding(profile) else { throw .notConfigured }
        if let masterRoute, masterRoute != route { stopMaster() }
        if typed == nil, !preferOwn, let shared = environment.sharedControlPath(profileID) {
            channel = .sessionTunnel
            login = .ready
            return ControlChannel(path: shared, host: route.options.serverHost, kind: .sessionTunnel)
        }
        while isOpeningMaster {
            try? await Task.sleep(for: .milliseconds(100))
            if Task.isCancelled { throw .cancelled }
        }
        if let master = runningMaster, masterRoute == route {
            channel = .ownLogin
            login = .ready
            return ControlChannel(path: master.controlPath, host: master.host, kind: .ownLogin)
        }
        // Held from here: reading a saved password can wait for Touch ID.
        isOpeningMaster = true
        defer { isOpeningMaster = false }

        var options = route.options
        var secret: String?
        var isSaved = false
        /// A typed password for an automatic login that failed while installing a key.
        let isOneTime = typed != nil && route.options.authentication == .automatic
        if isOneTime {
            secret = typed
            options.authentication = .password
        } else if route.options.authentication == .password {
            if let typed {
                secret = typed
            } else if let saved = await unlockedSavedPassword(profile, unattended: unattended) {
                secret = saved
                isSaved = true
            } else {
                login = .needsPassword(message: savedPasswordLocked
                                       ? "没有通过身份验证。请输入 SSH 密码，或再试一次已保存的密码。" : nil)
                throw .needsPassword
            }
        }
        if Task.isCancelled { throw .cancelled }
        guard route.matches(self.profile) else { throw .changed }
        login = .connecting
        let opened: SSHControlMaster
        do {
            opened = try await SSHControlMaster.open(options: options, password: secret, timeout: .seconds(30))
        } catch {
            switch error {
            case .failed(let failure):
                if failure.passwordRejected, isOneTime || (allowsPasswordFallback && route.options.authentication == .automatic) {
                    passwordIsOneTime = true
                    login = .needsPassword(message: isOneTime
                                           ? "SSH 服务器没有接受这个密码，请重新输入。"
                                           : "密钥登录失败。输入 SSH 密码以安装公钥，密码不会保存。")
                    throw .needsPassword
                }
                if failure.passwordRejected, route.options.authentication == .password {
                    if isSaved { environment.savedPasswords.remove(for: profileID, kind: .ssh) }
                    login = .needsPassword(message: isSaved
                                           ? "钥匙串中保存的 SSH 密码未通过验证，已将其删除。请重新输入。"
                                           : "SSH 服务器没有接受这个密码，请重新输入。")
                    throw .needsPassword
                }
                login = .failed(title: failure.title, detail: failure.detail)
                throw .login(failure)
            case .timedOut:
                let failure = SSHTunnelFailure(title: "连接 SSH 服务器超时",
                                               detail: "在限定时间内没有连上 \(route.options.summary)，请检查网络和地址。")
                login = .failed(title: failure.title, detail: failure.detail)
                throw .login(failure)
            case .setupFailed(let reason):
                login = .failed(title: "无法准备 SSH 登录", detail: reason)
                throw .setup(reason)
            case .cancelled:
                login = .idle
                throw .cancelled
            }
        }
        guard route.matches(self.profile) else {
            opened.stop()
            login = .idle
            throw .changed
        }
        passwordIsOneTime = false
        if let secret, !isSaved, !isOneTime, rememberPassword {
            try? environment.savedPasswords.save(secret, for: profile, kind: .ssh)
        }
        master = opened
        masterRoute = route
        opened.onExit { [weak self, weak opened] _ in
            Task { @MainActor in self?.masterEnded(opened) }
        }
        channel = .ownLogin
        login = .ready
        return ControlChannel(path: opened.controlPath, host: opened.host, kind: .ownLogin)
    }

    /// The saved SSH password, after Touch ID when that is on.
    private func unlockedSavedPassword(_ profile: ConnectionProfile, unattended: Bool) async -> String? {
        savedPasswordLocked = false
        guard environment.savedPasswords.hasPassword(for: profile, kind: .ssh) else { return nil }
        guard await environment.unlockSavedPassword(profileID, profile.name, unattended) else {
            savedPasswordLocked = true
            return nil
        }
        let passwords = environment.savedPasswords
        return await StartupSavedPasswords.readOnWorker {
            passwords.password(for: profile, kind: .ssh, intent: unattended ? .unattended : .userInitiated)
        }
    }

    private func masterEnded(_ ended: SSHControlMaster?) {
        guard let ended, master === ended else { return }
        master = nil
        masterRoute = nil
        if channel == .ownLogin {
            channel = nil
            if login == .ready { login = .idle }
        }
        if screenSharingPort != nil {
            screenSharingPort = nil
            forwardWatcher?.cancel()
            forwardWatcher = nil
        }
    }

    private func stopMaster() {
        let current = master
        master = nil
        masterRoute = nil
        current?.stop()
        if channel == .ownLogin {
            channel = nil
            if login == .ready { login = .idle }
        }
        screenSharingPort = nil
        forwardWatcher?.cancel()
        forwardWatcher = nil
    }

    // MARK: Lifetime

    private func windowChanged() {
        if isWindowOpen {
            idleStop?.cancel()
            idleStop = nil
            perform(.refresh)
            refreshTimer?.cancel()
            refreshTimer = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(60))
                    guard !Task.isCancelled, let self, self.isWindowOpen else { return }
                    if case .needsPassword = self.login { continue }
                    self.startRefresh(unattended: true)
                }
            }
        } else {
            refreshTimer?.cancel()
            refreshTimer = nil
            if case .needsPassword = login { cancelLogin() }
            scheduleIdleStop()
        }
    }

    private func workFinished() {
        if !isWindowOpen { scheduleIdleStop() }
    }

    /// The own login ends two minutes after the window closed, unless screen sharing uses it.
    private func scheduleIdleStop() {
        idleStop?.cancel()
        idleStop = Task { [weak self] in
            try? await Task.sleep(for: .seconds(120))
            guard let self, !Task.isCancelled, !self.isWindowOpen, self.work == nil,
                  self.screenSharingPort == nil else { return }
            self.stopMaster()
        }
    }

    func shutDown() {
        work?.cancel()
        refreshTask?.cancel()
        refreshTimer?.cancel()
        idleStop?.cancel()
        stopMaster()
    }

    private func observeProfile() {
        withObservationTracking {
            _ = profile?.tunnel
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.routeMayHaveChanged()
                self.observeProfile()
            }
        }
    }

    private func routeMayHaveChanged() {
        let current = profile.flatMap(SFTPRouteBinding.init)
        guard current != observedRoute else { return }
        observedRoute = current
        stopMaster()
        work?.cancel()
        serviceStatus = nil
        isOffline = false
        refreshError = nil
        pendingOperation = nil
        passwordIsOneTime = false
        keyInstall = .idle
        tuning = nil
        loadTuningBackup()
        allowList = nil
        startApps = nil
        loadAllowListBackup()
        login = .idle
        if let profile, let cached = environment.infoStore.load(CachedHostInfo.self, for: profileID),
           cached.server == profile.tunnel.summary {
            info = cached.info
        } else {
            info = nil
        }
        if isWindowOpen, current != nil { perform(.refresh) }
    }
}

/// The remote hosts of all devices, created on first use.
@Observable
@MainActor
final class RemoteHosts {
    private var models: [UUID: RemoteHostModel] = [:]
    private let environment: RemoteHostEnvironment
    @ObservationIgnored var openWindow: ((UUID) -> Void)?
    @ObservationIgnored private var listeningChecks: [UUID: (at: Date, listening: Bool?)] = [:]

    /// An interactive login in the chosen terminal.
    func openTerminal(_ profileID: UUID) {
        SSHTerminalLauncher.open(environment.profile(profileID), controlPath: environment.sharedControlPath(profileID))
    }

    init(environment: RemoteHostEnvironment) {
        self.environment = environment
    }

    func model(for profileID: UUID) -> RemoteHostModel {
        if let model = models[profileID] { return model }
        let model = RemoteHostModel(profileID: profileID, environment: environment)
        models[profileID] = model
        return model
    }

    /// Opens the device's host window, with a confirmation or an operation.
    func show(_ profileID: UUID, request: RemoteHostRequest? = nil, operation: RemoteHostModel.Operation? = nil) {
        let model = model(for: profileID)
        if let request { model.pendingRequest = request }
        if let operation { model.perform(operation) }
        openWindow?(profileID)
    }

    func showStartApps(_ profileID: UUID) {
        let model = model(for: profileID)
        model.showsRequestedStartApps = true
        show(profileID, operation: model.startApps == nil && !model.isBusy ? .listStartApps : nil)
    }

    func system(for profileID: UUID) -> RemoteSystem? {
        models[profileID]?.system ?? environment.profile(profileID)?.remoteSystem
    }

    /// Devices with an open screen sharing tunnel, for the sidebar.
    var screenSharingTunnels: [(profileID: UUID, port: Int)] {
        models.values.compactMap { model in model.screenSharingPort.map { (model.profileID, $0) } }
            .sorted { $0.port < $1.port }
    }

    /// Z1 for a tunnel profile: whether the RDP port listens on the SSH server. Uses this
    /// device's own login if open, else key authentication; never asks. At most every two minutes.
    func remoteDesktopListening(for profile: ConnectionProfile) async -> Bool? {
        guard RDPServiceRescue.canDetect(profile), let system = profile.remoteSystem ?? models[profile.id]?.info?.system
        else { return nil }
        if let last = listeningChecks[profile.id], Date().timeIntervalSince(last.at) < 120 { return last.listening }
        listeningChecks[profile.id] = (Date(), nil)
        let (script, input) = RDPServiceRescue.listening(system: system, port: profile.port)
        var output: RemoteCommandOutput?
        if let master = models[profile.id]?.runningMaster {
            output = try? await master.run(script, input: input, timeout: .seconds(8))
        } else if let arguments = RemoteCommandRunner.backgroundArguments(for: profile.tunnel, controlPath: nil,
                                                                          command: script.command) {
            output = try? await RemoteCommandRunner.run(arguments: arguments, input: input, timeout: .seconds(8))
        }
        let listening = output.flatMap { RDPServiceRescue.parseStatus($0.text)?.listening }
        listeningChecks[profile.id] = (Date(), listening)
        return listening
    }

    /// Z1 after a failed connection: the SSH server answers but the RDP port does not.
    func remoteDesktopDown(for profile: ConnectionProfile, tunnelReachedNothing: Bool) async -> Bool {
        guard RDPServiceRescue.canDetect(profile) else { return false }
        let ssh = await TCPProbe.probe(host: profile.tunnel.serverHost, port: profile.tunnel.port ?? 22)
        guard ssh.isReachable else { return false }
        if profile.tunnel.enabled {
            if tunnelReachedNothing { return true }
            listeningChecks[profile.id] = nil
            return await remoteDesktopListening(for: profile) == false
        }
        let rdp = await RDPProbe.probe(host: profile.host.trimmingCharacters(in: .whitespaces), port: profile.port)
        return !rdp.isReachable && rdp != .localNetworkDenied && rdp != .cancelled
    }

    /// The device was deleted: end its login and drop its cached host info.
    func forget(_ profileID: UUID) {
        models.removeValue(forKey: profileID)?.shutDown()
        listeningChecks[profileID] = nil
        environment.infoStore.remove(for: profileID)
        environment.tuningStore.remove(for: profileID)
        environment.allowListStore.remove(for: profileID)
    }

    /// The device as saved in the library.
    func savedProfile(_ profileID: UUID) -> ConnectionProfile? { environment.profile(profileID) }

    func closeAll() {
        for model in models.values { model.shutDown() }
    }
}

/// Whether anything on this Mac is connected to a local forward.
enum LocalPortActivity {
    /// When netstat cannot tell, the forward counts as used, so it is never closed by mistake.
    static func hasConnections(port: Int) async -> Bool {
        guard let output = try? await RemoteCommandRunner.run(arguments: ["-an", "-p", "tcp"], timeout: .seconds(5),
                                                              outputLimit: 4 * 1024 * 1024,
                                                              executableURL: URL(fileURLWithPath: "/usr/sbin/netstat")),
              !output.stdout.isEmpty
        else { return true }
        let local = "127.0.0.1.\(port)"
        return output.text.split(whereSeparator: \.isNewline).contains { line in
            let fields = line.split(separator: " ", omittingEmptySubsequences: true)
            return fields.count >= 6 && fields[5] == "ESTABLISHED" && (fields[3] == local || fields[4] == local)
        }
    }
}
