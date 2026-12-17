import AppKit
import Foundation
import SoleilCore
import Observation

/// One upload or download in a file browser's transfer list.
@Observable
@MainActor
final class FileTransfer: Identifiable {
    enum Direction {
        case upload, download
    }

    enum Destination: Equatable {
        /// A local folder (downloads).
        case local(URL)
        /// A remote folder (uploads).
        case remote(String)
        /// The SSH server's Downloads folder, resolved when the upload starts.
        case remoteDownloads
        case remoteDesktop
    }

    enum State: Equatable {
        case waiting
        case preparing
        case running
        case finished
        case failed(String)
        case cancelled
    }

    let id = UUID()
    let direction: Direction
    let name: String
    /// Download: the remote item; upload: nil.
    let remoteFile: RemoteFile?
    /// Upload: the local item; download: nil.
    let localURL: URL?
    let destination: Destination
    let expectedRoute: SFTPRouteBinding
    /// Shown under the name: "下载到 ~/Downloads", "上传到 /home/leo".
    var destinationText: String
    var state: State = .waiting
    var totalBytes: UInt64 = 0
    var bytesDone: UInt64 = 0
    var fileCount = 0
    var filesDone = 0
    var skipped = 0
    var currentFile = ""
    var startedAt: Date?
    var finishedAt: Date?
    /// Where a finished download ended up.
    var resultURL: URL?
    /// Where a finished upload ended up.
    var resultPath: String?
    /// What earlier attempts copied. A retry with the same value continues from there.
    let resume: TransferResume
    /// Bytes of `bytesDone` an earlier attempt copied.
    var resumedBytes: UInt64 = 0
    /// Upload: the remote folder once known, for removing a kept part.
    var resolvedFolder: String?
    /// A download made for a drag to Finder or another app: its copy sits in a temporary folder the
    /// drop takes it from, so the row neither shows that path nor offers to reveal or retry it.
    var isDragOut = false
    /// Goes as one .tar.gz (many small files) and is unpacked at the other end.
    var packed = false
    /// SHA-256 comparison after the transfer.
    var verification: TransferVerification?

    fileprivate var job: Task<Void, Never>?

    init(download file: RemoteFile, into directory: URL, expectedRoute: SFTPRouteBinding,
         resume: TransferResume = TransferResume()) {
        self.expectedRoute = expectedRoute
        self.resume = resume
        direction = .download
        name = file.name
        remoteFile = file
        localURL = nil
        destination = .local(directory)
        destinationText = "下载到 " + (directory.path as NSString).abbreviatingWithTildeInPath
    }

    init(upload url: URL, to destination: Destination, expectedRoute: SFTPRouteBinding,
         resume: TransferResume = TransferResume()) {
        self.expectedRoute = expectedRoute
        self.resume = resume
        direction = .upload
        name = url.lastPathComponent
        remoteFile = nil
        localURL = url
        self.destination = destination
        switch destination {
        case .remote(let path): destinationText = "上传到 \(path)"
        case .remoteDesktop: destinationText = "上传到远程桌面"
        default: destinationText = "上传到远程的“下载”文件夹"
        }
    }

    var isActive: Bool { state == .waiting || state == .preparing || state == .running }

    var fraction: Double? {
        guard state == .running || state == .finished, totalBytes > 0 else { return state == .finished ? 1 : nil }
        return min(1, Double(bytesDone) / Double(totalBytes))
    }

    var bytesPerSecond: Double? {
        guard let startedAt, bytesDone > resumedBytes else { return nil }
        let elapsed = (finishedAt ?? Date()).timeIntervalSince(startedAt)
        return elapsed > 0.2 ? Double(bytesDone - resumedBytes) / elapsed : nil
    }

    /// A download's kept part file or folder.
    var localPart: URL? {
        guard direction == .download, case let .local(directory) = destination else { return nil }
        return directory.appendingPathComponent(TransferResume.partName(name, token: resume.token))
    }

    /// An upload's kept part file or folder.
    var remotePart: String? {
        guard direction == .upload else { return nil }
        return resolvedFolder.map { RemotePath.join($0, TransferResume.partName(name, token: resume.token)) }
    }

    fileprivate func update(from meter: TransferMeter) {
        bytesDone = meter.bytes
        resumedBytes = meter.resumedBytes
        filesDone = meter.files
        currentFile = meter.currentFile
    }

    /// A fresh copy of this transfer, for "重试"; it continues from the kept part, if any.
    fileprivate func copy() -> FileTransfer {
        if let remoteFile, case let .local(directory) = destination {
            let copy = FileTransfer(download: remoteFile, into: directory, expectedRoute: expectedRoute, resume: resume)
            copy.destinationText = destinationText
            copy.packed = packed
            return copy
        }
        let copy = FileTransfer(upload: localURL!, to: destination, expectedRoute: expectedRoute, resume: resume)
        copy.resolvedFolder = resolvedFolder
        copy.packed = packed
        return copy
    }
}

/// What a file browser needs from the rest of the app.
struct FileBrowserEnvironment {
    var profile: @MainActor (UUID) -> ConnectionProfile?
    /// The running session's ControlMaster socket, if it has one.
    var sharedControlPath: @MainActor (UUID) -> String?
    var savedPasswords: SavedPasswords
    /// Whether a saved password may be read now (Touch ID when that is on). `unattended`
    /// logins (automatic reconnects) never ask.
    var unlockSavedPassword: @MainActor (_ profileID: UUID, _ device: String, _ unattended: Bool) async -> Bool
        = { _, _, _ in true }
    /// The open session that shares this device's bandwidth.
    var yieldSession: @MainActor (UUID) -> TransferYieldSession? = { _ in nil }
    /// The device's last speed test.
    var speedTest: @MainActor (UUID) async -> ConnectionSpeedMeasurement? = { _ in nil }
    /// Runs a script over the same SSH login (checksums, archives, packed transfers).
    var runCommand: @MainActor (UUID, RemoteScript, Data?, Duration) async throws -> RemoteCommandOutput
        = { _, _, _, _ in throw RemoteCommandError.connectionFailed(stderr: []) }
    /// Other places files can be copied to (SSH hosts and devices with an SSH server).
    var copyTargets: @MainActor () -> [(id: UUID, name: String)] = { [] }
    /// Opens a `tail -F` window for a remote file (SSH hosts only).
    var followLog: @MainActor (UUID, String) -> Bool = { _, _ in false }
    var canFollowLog: @MainActor (UUID) -> Bool = { _ in false }
}

/// SFTP browser state for one connection: login, current folder and transfers.
/// Lives as long as the app, so transfers continue while its window is closed.
@Observable
@MainActor
final class FileBrowserModel {
    enum Phase: Equatable {
        case idle
        case connecting
        case needsPassword(message: String?)
        case ready
        case failed(title: String, detail: String)
    }

    /// How the browser reached the SSH server.
    enum Route {
        /// Over the running session's tunnel (ControlMaster): no second login.
        case sessionTunnel
        case ownLogin
    }

    let profileID: UUID
    /// Which window shows this browser (`FileBrowsers.model(windowKey:)`).
    var windowKey = UUID()
    private(set) var phase: Phase = .idle
    var route: Route? { connection?.route }
    /// The folder being shown.
    private(set) var path = ""
    private(set) var home = ""
    /// Copies through this Mac (drags between windows, 复制到另一台服务器) running with this
    /// browser as their source or target; its connection stays until they end.
    var relays = 0
    /// The server's disks (磁盘 in the toolbar), read when that panel opens.
    var disks: DiskList = .idle
    /// The disk being mounted or ejected.
    var diskBusy: String?
    private(set) var entries: [RemoteFile] = []
    private(set) var isLoading = false
    /// Why the last folder could not be opened; the previous listing stays.
    var listError: String?
    /// A failed rename, delete or new folder.
    var operationError: String?
    var showHidden = false
    var rememberPassword = true
    /// A saved SSH password exists but identity was not verified; the form offers it again.
    private(set) var savedPasswordLocked = false
    private(set) var transfers: [FileTransfer] = []
    var isWindowOpen = false
    /// The cap in bytes per second while transfers give way to a session.
    private(set) var yieldCap: Double?
    /// The session they give way to.
    private(set) var yieldingTo: String?
    /// "这次不限速", until nothing is left to transfer.
    private(set) var yieldSkipped = false
    /// Shared by this device's transfers, which run one at a time.
    @ObservationIgnored let throttle = TransferThrottle()
    /// Remote files open in local apps.
    let editor = RemoteEditor()

    // File browser extras
    /// How the SFTP server is reached: the subsystem, a command (subsystem off) or `sudo -n` (root).
    private(set) var serverMode: SFTPServerMode = .subsystem
    /// The user turned on root mode; every write asks first.
    var rootMode = false
    /// A write waiting for the user's yes while in root mode.
    var pendingRootAction: RootAction?
    var favorites: [String] = []
    var recent: [String] = []
    var preview: FilePreview?
    /// The server's paths look like `/C:/…` (Windows OpenSSH).
    var isWindowsServer: Bool { home.range(of: "^/[A-Za-z]:", options: .regularExpression) != nil }
    var verifyChecksums: Bool {
        get { access(keyPath: \.verifyChecksums); return UserDefaults.standard.bool(forKey: "fileVerifySHA256") }
        set {
            withMutation(keyPath: \.verifyChecksums) { UserDefaults.standard.set(newValue, forKey: "fileVerifySHA256") }
        }
    }
    /// Set by `FileBrowsers`, for copies to another server.
    weak var browsers: FileBrowsers?
    /// A subsystem failure switched this browser to the command channel.
    var commandFallback = false

    struct ActiveConnection {
        let transport: SFTPConnection
        let expectedRoute: SFTPRouteBinding
        let route: Route
    }

    private struct LoginAttempt: Equatable {
        let id = UUID()
        let expectedRoute: SFTPRouteBinding
    }

    static let changedRouteMessage = "SSH 连接配置已更改。请重新连接后发起文件操作。"

    let environment: FileBrowserEnvironment
    var connection: ActiveConnection?
    private var loginAttempt: LoginAttempt?
    private var passwordRoute: SFTPRouteBinding?
    private var browsingRoute: SFTPRouteBinding?
    private var connectTask: Task<Void, Never>?
    private var queueTask: Task<Void, Never>?
    /// Reconnects while transfers wait for their connection.
    private var reconnectWatch: Task<Void, Never>?
    /// Remote parts of dropped transfers, removed once that route is connected again.
    private var pendingPartRemovals: [(route: SFTPRouteBinding, path: String)] = []
    /// How long transfers wait for a lost connection before they fail (and keep their part).
    private static let reconnectWaitLimit: Duration = .seconds(600)
    /// Open the remote Downloads folder after connecting (a drop on the device card).
    private var startInDownloads = false
    private var listGeneration = 0

    init(profileID: UUID, environment: FileBrowserEnvironment) {
        self.profileID = profileID
        self.environment = environment
        editor.client = { [weak self] in self?.readyConnection()?.transport.client }
        observeProfile()
    }

    var profile: ConnectionProfile? { environment.profile(profileID) }

    var hasActiveTransfers: Bool { transfers.contains(where: \.isActive) }

    /// Whether the login is still needed: the window is open, transfers run or a copy through
    /// this Mac uses this browser.
    var keepsLogin: Bool { isWindowOpen || hasActiveTransfers || relays > 0 }

    var visibleEntries: [RemoteFile] { showHidden ? entries : entries.filter { !$0.isHidden } }

    // MARK: Connecting

    /// Connects unless connected or connecting. A typed password belongs to its prompt's route.
    func connect(password: String? = nil, automatic: Bool = false) {
        let promptRoute = passwordRoute
        let current = reconcileRoute()
        guard connectTask == nil, phase != .ready else { return }
        if password != nil, promptRoute == nil || promptRoute != current {
            rejectChangedRoute()
            return
        }
        guard let profile else {
            phase = .failed(title: "连接配置已删除", detail: "这条连接已经不存在了。")
            return
        }
        guard let current else {
            phase = .failed(title: "没有设置 SSH 服务器",
                            detail: "没有设置 SSH 服务器")
            return
        }
        if let issue = profile.validationIssues().first(where: Self.isSSHIssue) {
            phase = .failed(title: "SSH 设置有误", detail: issue.message)
            return
        }
        let attempt = LoginAttempt(expectedRoute: current)
        loginAttempt = attempt
        passwordRoute = nil
        phase = .connecting
        let shouldRemember = rememberPassword
        connectTask = Task {
            await performConnect(profile, attempt: attempt, typedPassword: password, shouldRemember: shouldRemember,
                                 automatic: automatic)
            if loginAttempt == attempt {
                loginAttempt = nil
                connectTask = nil
            }
        }
    }

    private static func isSSHIssue(_ issue: ValidationIssue) -> Bool {
        switch issue {
        case .emptySSHHost, .invalidSSHPort, .invalidSSHField, .invalidSSHIdentityFile: return true
        default: return false
        }
    }

    private func isCurrent(_ attempt: LoginAttempt) -> Bool {
        guard !Task.isCancelled, loginAttempt == attempt else { return false }
        guard attempt.expectedRoute.matches(profile) else {
            reconcileRoute()
            return false
        }
        return true
    }

    private func performConnect(_ profile: ConnectionProfile, attempt: LoginAttempt, typedPassword: String?,
                                shouldRemember: Bool, automatic: Bool) async {
        guard isCurrent(attempt) else { return }
        let options = attempt.expectedRoute.options
        var mode: SFTPServerMode = rootMode ? .root : (commandFallback ? .command : .subsystem)

        if typedPassword == nil, let controlPath = environment.sharedControlPath(profileID) {
            var sharedFailure: SFTPConnectError?
            for _ in 0..<2 {
                let shared = SFTPConnection(arguments: SSHTunnelCommand.sftpArguments(for: options, reusing: controlPath,
                                                                                      mode: mode))
                do {
                    try await shared.open(timeout: .seconds(20))
                    serverMode = mode
                    if await adopt(shared, attempt: attempt, route: .sessionTunnel) { return }
                } catch let error as SFTPConnectError {
                    sharedFailure = error
                } catch {}
                shared.close()
                guard isCurrent(attempt) else { return }
                // The server has no SFTP subsystem: run sftp-server (or Perl) as a command.
                guard mode == .subsystem, let sharedFailure, Self.subsystemMissing(sharedFailure) else { break }
                mode = .command
                commandFallback = true
            }
            if mode == .root, let sharedFailure, let failure = Self.rootFailure(sharedFailure) {
                phase = .failed(title: failure.title, detail: failure.detail)
                return
            }
            // Fallback must still belong to this exact login attempt.
            guard isCurrent(attempt) else { return }
        }

        var secret: String?
        var isSaved = false
        if options.authentication == .password {
            var locked = false
            var saved: String?
            if typedPassword == nil, environment.savedPasswords.hasPassword(for: profile, kind: .ssh) {
                if await environment.unlockSavedPassword(profileID, profile.name, automatic) {
                    let passwords = environment.savedPasswords
                    saved = await StartupSavedPasswords.readOnWorker {
                        passwords.password(for: profile, kind: .ssh, intent: automatic ? .unattended : .userInitiated)
                    }
                } else {
                    locked = true
                }
                guard isCurrent(attempt) else { return }
            }
            savedPasswordLocked = locked
            if let typedPassword {
                secret = typedPassword
            } else if let saved {
                secret = saved
                isSaved = true
            } else {
                passwordRoute = attempt.expectedRoute
                phase = .needsPassword(message: locked
                    ? (automatic ? "输入 SSH 密码，或验证身份后使用已保存的密码。"
                                 : "没有通过身份验证。请输入 SSH 密码，或再试一次已保存的密码。")
                    : nil)
                return
            }
        }
        var own: SFTPConnection
        var openError: (any Error)?
        repeat {
            let responder: AskpassResponder?
            do {
                responder = try secret.map { try AskpassResponder(secret: $0) }
            } catch {
                phase = .failed(title: "无法准备 SSH 登录", detail: error.localizedDescription)
                return
            }
            own = SFTPConnection(arguments: SSHTunnelCommand.sftpArguments(for: options, mode: mode),
                                 environment: responder?.environment ?? [:])
            do {
                try await own.open { pid in responder?.expect(parent: pid) }
                openError = nil
            } catch {
                openError = error
                own.close()
            }
            responder?.stop()
            guard isCurrent(attempt) else { return }
            if mode == .subsystem, let failure = openError as? SFTPConnectError, Self.subsystemMissing(failure) {
                mode = .command
                commandFallback = true
                continue
            }
            break
        } while true
        if let error = openError {
            if mode == .root, let connectError = error as? SFTPConnectError,
               let failure = Self.rootFailure(connectError) {
                phase = .failed(title: failure.title, detail: failure.detail)
                return
            }
            let failure = (error as? SFTPConnectError ?? .launchFailed(error.localizedDescription)).failure(server: options.summary)
            if failure.passwordRejected && options.authentication == .password {
                if isSaved { environment.savedPasswords.remove(for: profileID, kind: .ssh) }
                passwordRoute = attempt.expectedRoute
                phase = .needsPassword(message: isSaved
                                       ? "钥匙串中保存的 SSH 密码未通过验证，已将其删除。请重新输入。"
                                       : "SSH 服务器没有接受这个密码，请重新输入。")
            } else if let connectError = error as? SFTPConnectError, Self.serverMissing(connectError) {
                phase = .failed(title: "这台服务器不能传文件",
                                detail: "\(options.summary) 没有开启 SFTP，也找不到 sftp-server 或 Perl。")
            } else {
                phase = .failed(title: failure.title, detail: failure.detail)
            }
            return
        }
        serverMode = mode
        guard isCurrent(attempt) else {
            own.close()
            return
        }
        if let secret, !isSaved, shouldRemember {
            try? environment.savedPasswords.save(secret, for: profile, kind: .ssh)
        }
        if !(await adopt(own, attempt: attempt, route: .ownLogin)) {
            own.close()
            guard isCurrent(attempt) else { return }
            phase = .failed(title: "SFTP 连接已断开", detail: "与 SSH 服务器的连接中断了。")
        }
    }

    private func adopt(_ transport: SFTPConnection, attempt: LoginAttempt, route: Route) async -> Bool {
        guard isCurrent(attempt) else { return false }
        let client = transport.client
        let resolvedHome = (try? await client.realPath(".")) ?? "/"
        var start = path.isEmpty ? resolvedHome : path
        if startInDownloads {
            start = (try? await client.downloadsDirectory()) ?? resolvedHome
        }
        guard isCurrent(attempt), client.closeReason == nil else { return false }

        startInDownloads = false
        home = resolvedHome
        browsingRoute = attempt.expectedRoute
        connection = ActiveConnection(transport: transport, expectedRoute: attempt.expectedRoute, route: route)
        loginAttempt = nil
        connectTask = nil
        transport.onExit { [weak self] _ in
            Task { @MainActor in self?.connectionEnded(transport) }
        }
        let removals = pendingPartRemovals.filter { $0.route == attempt.expectedRoute }
        pendingPartRemovals.removeAll { $0.route == attempt.expectedRoute }
        phase = .ready
        // The home listing takes its generation before the first suspension, so a folder asked
        // for once ready (a new window, a terminal's path) comes later and wins.
        await load(start)
        for removal in removals { try? await client.removeTree(removal.path) }
        runQueue()
        return true
    }

    private func connectionEnded(_ ended: SFTPConnection) {
        guard let previous = connection, previous.transport === ended else { return }
        guard previous.expectedRoute.matches(profile) else {
            reconcileRoute()
            return
        }
        connection = nil
        listGeneration += 1
        isLoading = false
        phase = .idle
        guard keepsLogin else { return }
        if previous.route == .sessionTunnel || hasActiveTransfers {
            // Running transfers wait and continue from their part once connected again.
            connect(automatic: true)
            if hasActiveTransfers { watchForReconnect() }
        } else {
            phase = .failed(title: "SFTP 连接已断开", detail: "与 SSH 服务器的连接中断了。")
        }
    }

    /// While transfers wait, logs in again as soon as the session's tunnel is back
    /// (checked every 2 s) or every 20 s on an own login; gives up after `reconnectWaitLimit`.
    private func watchForReconnect() {
        guard reconnectWatch == nil else { return }
        reconnectWatch = Task { [weak self] in
            var waitingSince = ContinuousClock.now
            var lastTry = ContinuousClock.now
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                guard let self, self.transfers.contains(where: { $0.state == .waiting }) else { break }
                switch self.phase {
                case .ready:
                    waitingSince = .now
                    continue
                case .connecting, .needsPassword:
                    break
                case .idle, .failed:
                    if self.environment.sharedControlPath(self.profileID) != nil
                        || ContinuousClock.now - lastTry > .seconds(20) {
                        lastTry = .now
                        self.connect(automatic: true)
                    }
                }
                if ContinuousClock.now - waitingSince > Self.reconnectWaitLimit, self.phase != .ready {
                    self.stopWaiting()
                    break
                }
            }
            self?.reconnectWatch = nil
        }
    }

    private func stopWaiting() {
        for transfer in transfers where transfer.state == .waiting {
            transfer.state = .failed(transfer.resume.hasProgress
                                     ? "连接中断后 10 分钟仍未恢复。点“继续”从断点接着传。"
                                     : "连接中断后 10 分钟仍未恢复。")
            transfer.finishedAt = Date()
        }
    }

    /// Removes what an interrupted attempt kept, once the transfer will not continue.
    private func discardPart(_ transfer: FileTransfer) {
        guard transfer.resume.hasProgress else { return }
        transfer.resume.reset()
        if let url = transfer.localPart { try? FileManager.default.removeItem(at: url) }
        guard let path = transfer.remotePart else { return }
        // Not readyConnection(): this also runs while the route is being reconciled.
        if phase == .ready, let ready = connection, ready.expectedRoute == transfer.expectedRoute {
            Task { try? await ready.transport.client.removeTree(path) }
        } else {
            pendingPartRemovals.append((route: transfer.expectedRoute, path: path))
        }
    }

    /// Before quitting or forgetting: failed transfers will not be continued.
    func discardKeptParts() {
        for transfer in transfers where !transfer.isActive && transfer.state != .finished { discardPart(transfer) }
    }

    /// Closes the SFTP connection; transfers that are still running fail.
    func disconnect() {
        connectTask?.cancel()
        connectTask = nil
        loginAttempt = nil
        passwordRoute = nil
        listGeneration += 1
        isLoading = false
        let old = connection
        connection = nil
        old?.transport.close()
        if phase != .idle { phase = .idle }
    }

    private func observeProfile() {
        withObservationTracking {
            _ = profile?.tunnel
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.reconcileRoute()
                self.observeProfile()
            }
        }
    }

    @discardableResult
    func reconcileRoute() -> SFTPRouteBinding? {
        let current = profile.flatMap(SFTPRouteBinding.init)
        let held = connection?.expectedRoute ?? loginAttempt?.expectedRoute ?? passwordRoute ?? browsingRoute
        if let held, held != current { rejectChangedRoute() }
        for transfer in transfers where transfer.isActive && transfer.expectedRoute != current {
            if transfer.state == .waiting {
                transfer.state = .failed(Self.changedRouteMessage)
                transfer.finishedAt = Date()
                discardPart(transfer)
            } else {
                transfer.job?.cancel()
            }
        }
        return current
    }

    private func rejectChangedRoute() {
        disconnect()
        browsingRoute = nil
        path = ""
        home = ""
        entries = []
        startInDownloads = false
        listError = nil
        phase = .failed(title: "SSH 连接配置已更改", detail: Self.changedRouteMessage)
    }

    func readyConnection() -> ActiveConnection? {
        guard let current = reconcileRoute(), phase == .ready,
              let connection, connection.expectedRoute == current else { return nil }
        return connection
    }

    func windowClosed() {
        isWindowOpen = false
        // Root mode lasts while the window is open.
        pendingRootAction = nil
        if rootMode {
            rootMode = false
            if !keepsLogin { disconnect() }
        }
        guard !editor.edits.isEmpty else {
            if !keepsLogin { disconnect() }
            return
        }
        Task {
            await editor.windowClosed()
            if !keepsLogin { disconnect() }
        }
    }

    // MARK: Browsing

    func open(_ target: String) {
        Task { await load(target) }
    }

    func openFile(_ file: RemoteFile) {
        if file.isDirectoryLike {
            open(file.path)
        } else {
            download([file])
        }
    }

    func goUp() { open(RemotePath.parent(of: path)) }
    func goHome() { open(home) }
    func refresh() { open(path) }

    func load(_ target: String) async {
        guard let ready = readyConnection() else { return }
        let client = ready.transport.client
        listGeneration += 1
        let generation = listGeneration
        isLoading = true
        defer { if generation == listGeneration { isLoading = false } }
        do {
            let resolved = try await client.realPath(target)
            let files = try await client.files(in: resolved)
            guard generation == listGeneration, ready.expectedRoute.matches(profile),
                  connection?.transport === ready.transport else { return }
            path = resolved
            entries = files
            listError = nil
            noteVisited(resolved)
        } catch {
            guard generation == listGeneration, ready.expectedRoute.matches(profile),
                  connection?.transport === ready.transport else { return }
            listError = "无法打开 \(target)：\(error.localizedDescription)"
        }
    }

    // MARK: Editing

    func makeFolder(named name: String) {
        let name = name.trimmingCharacters(in: .whitespaces)
        guard RemotePath.isSafeName(name) else {
            operationError = "文件夹名称无效：不能为空，也不能包含“/”。"
            return
        }
        confirmingRoot("新建文件夹“\(name)”") { [self] in
            perform(record: ("新建文件夹", RemotePath.join(path, name))) { client, folder in
                try await client.makeDirectory(RemotePath.join(folder, name))
            }
        }
    }

    func rename(_ file: RemoteFile, to newName: String) {
        let newName = newName.trimmingCharacters(in: .whitespaces)
        guard newName != file.name else { return }
        guard RemotePath.isSafeName(newName) else {
            operationError = "名称无效：不能为空，也不能包含“/”。"
            return
        }
        let target = RemotePath.join(RemotePath.parent(of: file.path), newName)
        confirmingRoot("把“\(file.name)”重命名为“\(newName)”") { [self] in
            perform(record: ("重命名", "\(file.path) → \(newName)")) { client, _ in
                if try await client.exists(target) { throw RenameConflict(name: newName) }
                try await client.rename(file.path, to: target)
            }
        }
    }

    func delete(_ files: [RemoteFile]) {
        // The view already asked; root mode asks again, naming root.
        confirmingRoot("删除\(files.count == 1 ? "“\(files[0].name)”" : " \(files.count) 个项目")") { [self] in
            perform(record: ("删除", files.map(\.path).joined(separator: ", "))) { client, _ in
                for file in files { try await client.removeTree(file.path) }
            }
        }
    }

    private struct RenameConflict: LocalizedError {
        let name: String
        var errorDescription: String? { "已经有名为“\(name)”的项目" }
    }

    func perform(record: (action: String, detail: String)? = nil,
                 _ operation: @escaping @MainActor (SFTPClient, String) async throws -> Void) {
        guard let ready = readyConnection() else { return }
        let folder = path
        Task {
            guard ready.expectedRoute.matches(profile), connection?.transport === ready.transport else { return }
            do {
                try await operation(ready.transport.client, folder)
                if let record { noteActivity(record.action, record.detail) }
            } catch {
                if let record { noteActivity(record.action, record.detail, ok: false) }
                if connection?.transport === ready.transport { operationError = error.localizedDescription }
            }
            if connection?.transport === ready.transport, path == folder { await load(folder) }
        }
    }

    // MARK: Transfers

    static var localDownloadsFolder: URL {
        FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
    }

    func download(_ files: [RemoteFile], into directory: URL = FileBrowserModel.localDownloadsFolder) {
        guard let ready = readyConnection() else { return }
        enqueue(files.map { FileTransfer(download: $0, into: directory, expectedRoute: ready.expectedRoute) })
    }

    /// Dragging a row out to Finder, the desktop or another app: downloads `file` through the transfer queue
    /// (so it shows progress and can be cancelled) into a folder of its own, and returns the downloaded item.
    /// The drop target copies it from there; staging folders older than a day are removed on the next drag.
    func downloadForDrag(_ file: RemoteFile) async throws -> URL {
        guard let ready = readyConnection() else { throw SFTPError.connectionClosed }
        let folder = try Self.dragStagingFolder()
        let transfer = FileTransfer(download: file, into: folder, expectedRoute: ready.expectedRoute)
        transfer.destinationText = "拖到访达或其他 App"
        transfer.isDragOut = true
        enqueue([transfer])
        while true {
            switch transfer.state {
            case .finished:
                guard let url = transfer.resultURL else { throw SFTPError.connectionClosed }
                return url
            case .failed(let message):
                throw NSError(domain: "Soleil.FileDrag", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
            case .cancelled:
                throw CancellationError()
            case .waiting, .preparing, .running:
                try await Task.sleep(for: .milliseconds(150))
            }
        }
    }

    private static func dragStagingFolder() throws -> URL {
        let fileManager = FileManager.default
        let root = fileManager.temporaryDirectory.appendingPathComponent("Soleil-drag", isDirectory: true)
        try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        let dayAgo = Date().addingTimeInterval(-86_400)
        for old in (try? fileManager.contentsOfDirectory(at: root, includingPropertiesForKeys: [.creationDateKey])) ?? [] {
            let created = (try? old.resourceValues(forKeys: [.creationDateKey]))?.creationDate ?? .distantPast
            if created < dayAgo { try? fileManager.removeItem(at: old) }
        }
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    /// Downloads into the connection's transfer folder, which the session shows as `\\tsclient\Soleil`.
    func sendToRemoteDesktop(_ files: [RemoteFile]) {
        guard let ready = readyConnection(), let profile else { return }
        do {
            let folder = try TransferFolder.prepare(for: profile)
            enqueue(files.map {
                let transfer = FileTransfer(download: $0, into: folder, expectedRoute: ready.expectedRoute)
                transfer.destinationText = "发送到远程桌面（Soleil 中转文件夹）"
                return transfer
            })
        } catch {
            operationError = "无法创建中转文件夹：\(error.localizedDescription)"
        }
    }

    /// Uploads into the folder being shown.
    func upload(_ urls: [URL]) {
        let folder = path
        confirmingRoot("上传 \(urls.count) 项到 \(folder)") { [self] in
            guard let ready = readyConnection(), !folder.isEmpty else { return }
            enqueue(urls.map { FileTransfer(upload: $0, to: .remote(folder), expectedRoute: ready.expectedRoute) })
        }
    }

    /// A drop on the device card: upload into the SSH server's Downloads folder,
    /// connecting first if needed.
    func uploadToRemoteDownloads(_ urls: [URL]) {
        guard let expected = reconcileRoute() else { return }
        if phase != .ready && path.isEmpty { startInDownloads = true }
        enqueue(urls.map { FileTransfer(upload: $0, to: .remoteDownloads, expectedRoute: expected) })
        if case .failed = phase { connect() }
    }

    func uploadToRemoteDesktop(_ urls: [URL]) {
        guard let expected = reconcileRoute() else { return }
        enqueue(urls.map { FileTransfer(upload: $0, to: .remoteDesktop, expectedRoute: expected) })
        if case .failed = phase { connect() }
    }

    func cancel(_ transfer: FileTransfer) {
        if transfer.state == .waiting {
            transfer.state = .cancelled
            transfer.finishedAt = Date()
            discardPart(transfer)
        } else {
            transfer.job?.cancel()
        }
    }

    func retry(_ transfer: FileTransfer) {
        guard transfer.expectedRoute == reconcileRoute() else {
            operationError = Self.changedRouteMessage
            return
        }
        transfers.removeAll { $0 === transfer }
        enqueue([transfer.copy()])
    }

    /// "这次不限速".
    func skipYielding() {
        yieldSkipped = true
        setYield(nil, to: nil)
    }

    private func setYield(_ cap: Double?, to session: String?, measuring: Bool = false) {
        throttle.setProbing(measuring)
        throttle.setRate(cap)
        if yieldCap != cap { yieldCap = cap }
        let name = cap == nil ? nil : session
        if yieldingTo != name { yieldingTo = name }
    }

    /// About once a second, caps `transfer` while a session to the same device is open
    /// and the device prefers its sessions.
    private func yield(during transfer: FileTransfer, meter: TransferMeter) -> Task<Void, Never> {
        Task { [weak self] in
            var policy: TransferYieldPolicy?
            var lastSample: Date?
            while !Task.isCancelled {
                guard let self else { return }
                guard let priority = self.profile?.transferPriority, priority != .transfer, !self.yieldSkipped,
                      let session = self.environment.yieldSession(self.profileID) else {
                    policy = nil
                    self.setYield(nil, to: nil)
                    try? await Task.sleep(for: .seconds(1))
                    continue
                }
                if priority == .fixed, let rate = self.profile?.transferRateLimit {
                    // The user's own cap: no measuring, no adjusting.
                    policy = nil
                    self.setYield(Double(rate), to: session.name)
                    try? await Task.sleep(for: .seconds(1))
                    continue
                }
                if policy == nil {
                    // Until the cap is known, keep little in flight: a full window would fill a
                    // slow link for seconds before any cap could act.
                    self.setYield(nil, to: session.name, measuring: true)
                    let test = await self.environment.speedTest(self.profileID)
                    let mbps = transfer.direction == .download ? test?.downloadMbps : test?.uploadMbps
                    let before = session.samples.suffix(10)
                    policy = TransferYieldPolicy(speedTestBytesPerSecond: mbps.map { $0 * 1_000_000 / 8 },
                                                 baselineRTT: TransferYieldPolicy.median(before.compactMap(\.rttMs)),
                                                 baselineFPS: TransferYieldPolicy.median(before.compactMap(\.fps)))
                    lastSample = session.samples.last?.time
                }
                policy?.observeTransfer(bytes: meter.bytes - meter.resumedBytes, at: Date())
                if let sample = session.samples.last, sample.time != lastSample {
                    lastSample = sample.time
                    policy?.observeSession(rttMs: sample.rttMs, fps: sample.fps, downloadMbps: sample.downloadMbps,
                                           at: sample.time)
                }
                self.setYield(policy?.cap, to: session.name, measuring: policy?.isMeasuring ?? false)
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    func clearFinished() {
        discardKeptParts()
        transfers.removeAll { !$0.isActive }
    }

    func reveal(_ transfer: FileTransfer) {
        if let url = transfer.resultURL {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        } else if transfer.expectedRoute == reconcileRoute(), let remote = transfer.resultPath {
            open(RemotePath.parent(of: remote))
        }
    }

    func enqueue(_ new: [FileTransfer]) {
        guard !new.isEmpty else { return }
        transfers += new
        reconcileRoute()
        if phase == .ready { runQueue() } else if phase == .idle { connect() }
    }

    /// Runs waiting transfers one after another while connected.
    private func runQueue() {
        guard queueTask == nil else { return }
        queueTask = Task {
            while let ready = readyConnection(), ready.transport.client.closeReason == nil,
                  let next = transfers.first(where: { $0.state == .waiting }) {
                guard ready.expectedRoute.allows(next.expectedRoute, current: profile) else {
                    next.state = .failed(Self.changedRouteMessage)
                    next.finishedAt = Date()
                    continue
                }
                await run(next, using: ready)
            }
            queueTask = nil
            if !keepsLogin { disconnect() }
        }
    }

    private func run(_ transfer: FileTransfer, using ready: ActiveConnection) async {
        let client = ready.transport.client
        let meter = TransferMeter(throttle: throttle)
        transfer.state = .preparing
        let poll = Task { [weak transfer] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                transfer?.update(from: meter)
            }
        }
        let yielding = yield(during: transfer, meter: meter)
        let job = Task {
            do {
                try requireRoute(for: transfer, connection: ready)
                if transfer.packed {
                    try await runPacked(transfer, using: ready, meter: meter)
                    transfer.state = .finished
                    return
                }
                switch transfer.direction {
                case .download:
                    guard let file = transfer.remoteFile, case let .local(directory) = transfer.destination else { return }
                    let plan = try await client.downloadPlan(for: file)
                    try requireRoute(for: transfer, connection: ready)
                    start(transfer, plan: plan)
                    transfer.resultURL = try await client.download(plan, named: file.name, into: directory, meter: meter,
                                                                   resume: transfer.resume)
                case .upload:
                    guard let url = transfer.localURL else { return }
                    let plan = try await Task.detached { try TransferPlan.upload(url) }.value
                    try requireRoute(for: transfer, connection: ready)
                    let folder: String
                    switch transfer.destination {
                    case .remote(let remote): folder = remote
                    case .remoteDownloads:
                        folder = try await client.downloadsDirectory()
                        transfer.destinationText = "上传到 \(folder)"
                    case .remoteDesktop:
                        folder = try await client.desktopDirectory()
                        transfer.destinationText = "上传到 \(folder)"
                    case .local: return
                    }
                    try requireRoute(for: transfer, connection: ready)
                    if let previous = transfer.resolvedFolder, previous != folder { transfer.resume.reset() }
                    transfer.resolvedFolder = folder
                    start(transfer, plan: plan)
                    let remote = try await client.upload(plan, named: url.lastPathComponent, into: folder, meter: meter,
                                                         resume: transfer.resume)
                    transfer.resultPath = remote
                    if connection?.transport === ready.transport, path == folder { await load(folder) }
                }
                transfer.state = .finished
            } catch where !transfer.expectedRoute.matches(profile) {
                transfer.state = .failed(Self.changedRouteMessage)
            } catch is CancellationError {
                transfer.state = .cancelled
            } catch let error as SFTPError where error == .connectionClosed && transfer.packed {
                transfer.state = .failed(error.localizedDescription)
            } catch let error as SFTPError where error == .connectionClosed {
                // The route still matches, so the transfer continues from its part on the next login.
                transfer.state = .waiting
            } catch {
                transfer.state = .failed(error.localizedDescription)
            }
        }
        transfer.job = job
        await job.value
        transfer.job = nil
        notifyIfTransfersSettled()
        poll.cancel()
        yielding.cancel()
        if !transfers.contains(where: { $0.state == .waiting }) {
            setYield(nil, to: nil)
            yieldSkipped = false
        }
        transfer.update(from: meter)
        if !transfer.isActive { transfer.finishedAt = Date() }
        switch transfer.state {
        case .finished, .failed:
            if !transfer.isDragOut {
                noteActivity(transfer.direction == .download ? "下载" : "上传",
                             transfer.name + (transfer.packed ? "（打包）" : ""), ok: transfer.state == .finished)
            }
        default: break
        }
        if transfer.state == .finished, verifyChecksums, !transfer.isDragOut { verify(transfer) }
        if transfer.state == .waiting {
            watchForReconnect()
        } else if transfer.state != .finished {
            discardPart(transfer)
        }
    }

    func requireRoute(for transfer: FileTransfer, connection ready: ActiveConnection) throws {
        try Task.checkCancellation()
        guard ready.expectedRoute.allows(transfer.expectedRoute, current: profile),
              connection?.transport === ready.transport else { throw SFTPError.connectionClosed }
    }

    func start(_ transfer: FileTransfer, plan: TransferPlan) {
        transfer.totalBytes = plan.totalBytes
        transfer.fileCount = plan.fileCount
        transfer.skipped = plan.skipped
        transfer.startedAt = Date()
        transfer.state = .running
    }
}

/// The file browsers of all connections, created on first use.
@Observable
@MainActor
final class FileBrowsers {
    /// By window: a host's first file window uses its profile id, more windows their own id.
    private var models: [UUID: FileBrowserModel] = [:]
    private let environment: FileBrowserEnvironment

    init(environment: FileBrowserEnvironment) {
        self.environment = environment
        RemoteEditor.removeLeftovers()
    }

    /// The browser of `profileID`'s first window, or of the extra window `window`.
    func model(for profileID: UUID, window: UUID? = nil) -> FileBrowserModel {
        let key = window ?? profileID
        if let model = models[key] { return model }
        let model = FileBrowserModel(profileID: profileID, environment: environment)
        model.browsers = self
        model.windowKey = key
        models[key] = model
        return model
    }

    /// A window's browser, for drags between windows.
    func model(windowKey: UUID) -> FileBrowserModel? { models[windowKey] }

    /// An extra window closed: forget its browser once nothing runs in it.
    func releaseExtraWindow(_ window: UUID) {
        guard let model = models[window], model.windowKey != model.profileID else { return }
        Task {
            // Transfers, copies through this Mac and remote edits (the close may still be asking
            // about unsent saves) keep its login.
            while model.hasActiveTransfers || model.relays > 0 || !model.editor.edits.isEmpty {
                try? await Task.sleep(for: .seconds(1))
                if model.isWindowOpen { return }
            }
            guard !model.isWindowOpen else { return }
            model.disconnect()
            models[window] = nil
        }
    }

    private func models(of profileID: UUID) -> [FileBrowserModel] {
        models.values.filter { $0.profileID == profileID }
    }

    var activeTransferCount: Int {
        models.values.reduce(0) { $0 + $1.transfers.filter(\.isActive).count }
    }

    func activeTransferCount(for profileID: UUID) -> Int {
        models(of: profileID).reduce(0) { $0 + $1.transfers.filter(\.isActive).count }
    }

    /// Before a remote restart or shutdown, so part files are removed instead of left behind.
    func cancelTransfers(for profileID: UUID) {
        for model in models(of: profileID) {
            for transfer in model.transfers where transfer.isActive { model.cancel(transfer) }
        }
    }

    /// "正在传输 2 个 · 45%" for the device card, or nil.
    func transferSummary(for profileID: UUID) -> String? {
        let active = models(of: profileID).flatMap { $0.transfers.filter(\.isActive) }
        guard !active.isEmpty else { return nil }
        let total = active.reduce(UInt64(0)) { $0 + $1.totalBytes }
        let done = active.reduce(UInt64(0)) { $0 + $1.bytesDone }
        let percent = total > 0 ? " · \(Int(Double(done) / Double(total) * 100))%" : ""
        return active.count == 1 ? "正在传输“\(active[0].name)”\(percent)" : "正在传输 \(active.count) 项\(percent)"
    }

    func closeAll() {
        for model in models.values {
            for transfer in model.transfers where transfer.isActive { model.cancel(transfer) }
            model.discardKeptParts()
            model.editor.keepCopies(reveal: false)
            model.disconnect()
        }
    }

    /// Cancels every transfer and waits until they cleaned up their part files, at most `limit`.
    func cancelAll(waitingUpTo limit: Duration) async {
        for model in models.values {
            for transfer in model.transfers where transfer.isActive { model.cancel(transfer) }
        }
        let deadline = ContinuousClock.now + limit
        while activeTransferCount > 0 && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    func forget(_ profileID: UUID) {
        for (key, model) in models where model.profileID == profileID {
            model.disconnect()
            models[key] = nil
        }
    }
}
