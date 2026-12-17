import AppKit
import SoleilCore

/// "扫描 Windows 上的程序": the Start menu read through the RDP session (`RemoteAppScan`), so
/// devices without an SSH server can pick programs instead of typing paths. One model per device;
/// `RemoteAppScanWindow` shows it.
@Observable
@MainActor
final class RemoteAppScans {
    @ObservationIgnored var openWindow: ((UUID) -> Void)?
    @ObservationIgnored private var models: [UUID: RemoteAppScanModel] = [:]
    private let library: DeviceListViewModel
    private let coordinator: SessionCoordinator
    private let hosts: RemoteHosts

    init(library: DeviceListViewModel, coordinator: SessionCoordinator, hosts: RemoteHosts) {
        self.library = library
        self.coordinator = coordinator
        self.hosts = hosts
    }

    func model(for profileID: UUID) -> RemoteAppScanModel {
        if let model = models[profileID] { return model }
        let model = RemoteAppScanModel(profileID: profileID, library: library, coordinator: coordinator, hosts: hosts)
        models[profileID] = model
        return model
    }

    /// Opens the window. With a RemoteApp session already open the scan starts at once (nobody
    /// is signed out); otherwise the window first says what connecting does.
    func show(_ profileID: UUID) {
        openWindow?(profileID)
        let model = model(for: profileID)
        if !model.isRunning, model.listing == nil, model.hasRemoteAppSession { model.start() }
    }

    func forget(_ profileID: UUID) {
        models.removeValue(forKey: profileID)?.cancel()
    }
}

@Observable
@MainActor
final class RemoteAppScanModel {
    enum Phase: Equatable {
        case idle, connecting, scanning, finished
        case failed(title: String, detail: String)
    }

    /// The scan program waits up to 90 s for the folder; reading icons takes a few more seconds.
    static let resultTimeout: Duration = .seconds(150)
    static let connectTimeout: Duration = .seconds(120)

    let profileID: UUID
    private(set) var phase: Phase = .idle
    private(set) var listing: RemoteAppCatalog.Listing?
    /// `note` lines of the scan (why icons are missing).
    private(set) var notes: [String] = []
    var filter = ""
    @ObservationIgnored private var task: Task<Void, Never>?
    private let library: DeviceListViewModel
    private unowned let coordinator: SessionCoordinator
    private let hosts: RemoteHosts
    private var sshFallbackRoute: SessionRouteSelection?

    init(profileID: UUID, library: DeviceListViewModel, coordinator: SessionCoordinator, hosts: RemoteHosts) {
        self.profileID = profileID
        self.library = library
        self.coordinator = coordinator
        self.hosts = hosts
    }

    var profile: ConnectionProfile? { library.profile(id: profileID) }
    var isRunning: Bool { phase == .connecting || phase == .scanning }
    var isTemporary: Bool { library.temporaryIDs.contains(profileID) }

    var canReadStartMenuOverSSH: Bool {
        guard !isTemporary, let selection = sshFallbackRoute?.refreshed(in: profile) else { return false }
        return RemoteAppScan.canReadStartMenuOverSSH(selection.actual)
    }

    func readStartMenuOverSSH() {
        guard canReadStartMenuOverSSH else { return }
        hosts.showStartApps(profileID)
    }
    /// A RemoteApp session of the device is open: the scan runs inside it.
    var hasRemoteAppSession: Bool { coordinator.remoteAppControl(for: profileID) != nil }
    /// The device's editor is open; adding now would be lost when it saves.
    var isBeingEdited: Bool {
        if case let .editor(profile, _) = coordinator.activeSheet { return profile.id == profileID }
        return false
    }
    var canImportApps: Bool { profile != nil && !isTemporary && !isBeingEdited }

    var apps: [StartApp] {
        let all = listing?.apps ?? []
        let text = filter.trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? all : all.filter {
            $0.name.localizedCaseInsensitiveContains(text) || $0.appID.localizedCaseInsensitiveContains(text)
        }
    }

    func start() {
        guard task == nil else { return }
        listing = nil
        notes = []
        sshFallbackRoute = nil
        task = Task { [weak self] in
            await self?.run()
            self?.task = nil
        }
    }

    func cancel() {
        task?.cancel()
    }

    // MARK: Adding

    func remoteApp(for app: StartApp) -> RemoteApp? {
        listing.map { RemoteAppCatalog.remoteApp(for: app, windowsFolder: $0.windowsFolder) }
    }

    func problem(for app: StartApp) -> String? {
        listing.flatMap { RemoteAppCatalog.problem(for: app, windowsFolder: $0.windowsFolder) }
    }

    func isAdded(_ app: StartApp) -> Bool {
        guard let listing, let profile else { return false }
        return RemoteAppCatalog.isSaved(app, in: profile.remoteApps, windowsFolder: listing.windowsFolder)
    }

    func add(_ app: StartApp) {
        guard !isBeingEdited, problem(for: app) == nil, let remote = remoteApp(for: app), var profile,
              !isAdded(app) else { return }
        profile.remoteApps.append(remote)
        library.update(profile)
    }

    func addImportedApps(_ apps: [RemoteApp], for original: ConnectionProfile) -> Int {
        guard canImportApps, var profile,
              original.id == profile.id, original.host == profile.host, original.port == profile.port
        else { return 0 }
        let priorCount = profile.remoteApps.count
        for app in apps where (try? app.validate()) != nil {
            if !profile.remoteApps.contains(where: { RemoteAppCatalog.same($0, app) }) {
                profile.remoteApps.append(app)
            }
        }
        let added = profile.remoteApps.count - priorCount
        if added > 0 { library.update(profile) }
        return added
    }

    // MARK: Scanning

    private func run() async {
        if let control = coordinator.remoteAppControl(for: profileID) {
            await scan(with: control, launchInSession: true)
            return
        }
        if coordinator.hasActivity(for: profileID) {
            if coordinator.remoteApp(of: profileID) != nil || coordinator.remoteAppLaunches[profileID] != nil {
                fail("远程程序还在连接", "连上并打开第一个程序后再扫描。")
                return
            }
            guard confirmLeavingDesktop() else { return }
            coordinator.disconnect(profileID)
            guard await wait(for: .seconds(15), until: { !$0.coordinator.hasActivity(for: $0.profileID) }) else {
                fail("桌面会话没有断开", "稍后再试。")
                return
            }
        }

        phase = .connecting
        guard let launchID = coordinator.connectForRemoteAppScan(profileID) else {
            fail("无法开始连接", "请检查设备是否仍在列表中，或稍后再试。")
            return
        }
        defer { coordinator.finishRemoteAppScan(profileID, launchID: launchID) }
        var control: EngineControlServer?
        let deadline = ContinuousClock.now + Self.connectTimeout
        var quietSince: ContinuousClock.Instant?
        while control == nil {
            if Task.isCancelled {
                coordinator.disconnect(profileID)
                phase = .idle
                return
            }
            if showConnectionFailure() { return }
            control = coordinator.remoteAppControl(for: profileID)
            if control != nil { break }
            // Nothing running and no password asked for, for a moment: the connection is over.
            if coordinator.hasActivity(for: profileID) || isAskingForPassword {
                quietSince = nil
            } else if let since = quietSince, since.duration(to: .now) > .seconds(2) {
                fail("没有连上", "连接没有建立，或 Windows 没有打开扫描程序。")
                return
            } else if quietSince == nil {
                quietSince = .now
            }
            guard ContinuousClock.now < deadline else {
                coordinator.disconnect(profileID)
                fail("连接超时", "两分钟内没有连上。")
                return
            }
            try? await Task.sleep(for: .milliseconds(300))
        }
        guard let control else { return }
        await scan(with: control, launchInSession: false)
        // The scan's own connection; the program keeps running on Windows (see `launcher`).
        coordinator.disconnect(profileID)
    }

    private var isAskingForPassword: Bool {
        if case let .password(request) = coordinator.activeSheet { return request.profileID == profileID }
        return false
    }

    private func scan(with control: EngineControlServer, launchInSession: Bool) async {
        phase = .scanning
        let folder: URL
        do {
            folder = try RemoteAppScan.makeFolder(in: control.directory)
        } catch {
            fail("没能准备扫描用的文件夹", error.localizedDescription)
            return
        }
        defer { try? FileManager.default.removeItem(at: folder) }
        do {
            try await control.send(.driveAdd(name: RemoteAppScan.driveName, path: folder.path), timeout: .seconds(10))
        } catch {
            if !showConnectionFailure() { fail("没能把文件夹借给 Windows", Self.describe(error)) }
            return
        }
        let outcome = await result(in: folder, control: control, launchInSession: launchInSession)
        try? await control.send(.driveRemove(name: RemoteAppScan.driveName), timeout: .seconds(5))
        guard let outcome else { return }
        switch outcome {
        case let .listing(found, notes):
            listing = found
            self.notes = notes
            phase = .finished
        case let .failed(reason):
            fail("扫描没有完成", reason)
        }
    }

    private func result(in folder: URL, control: EngineControlServer,
                        launchInSession: Bool) async -> RemoteAppScan.Outcome? {
        if launchInSession {
            do {
                try await control.send(try RemoteAppScan.launcher(guardSession: false).executeCommand(),
                                       timeout: .seconds(10))
            } catch {
                fail("Windows 没有打开扫描程序", Self.describe(error))
                return nil
            }
        }
        let deadline = ContinuousClock.now + Self.resultTimeout
        while ContinuousClock.now < deadline {
            if let outcome = RemoteAppScan.outcome(in: folder) { return outcome }
            if Task.isCancelled {
                phase = .idle
                return nil
            }
            guard coordinator.remoteAppControl(for: profileID) === control else {
                if showConnectionFailure() { return nil }
                fail("会话已经结束", "扫描完成前远程程序会话断开了。")
                return nil
            }
            try? await Task.sleep(for: .milliseconds(500))
        }
        fail("Windows 没有写回结果",
             "可能是 Windows 不允许把这台 Mac 的文件夹共享给远程会话（组策略“不允许驱动器重定向”），"
                + "或者 PowerShell 被禁用了。")
        return nil
    }

    private func wait(for timeout: Duration, until done: (RemoteAppScanModel) -> Bool) async -> Bool {
        let deadline = ContinuousClock.now + timeout
        while !done(self) {
            guard ContinuousClock.now < deadline, !Task.isCancelled else { return false }
            try? await Task.sleep(for: .milliseconds(200))
        }
        return true
    }

    private func fail(_ title: String, _ detail: String) {
        phase = .failed(title: title, detail: detail)
    }

    private func showConnectionFailure() -> Bool {
        guard let failure = coordinator.takeRemoteAppScanFailure(profileID) else { return false }
        if failure.error.tag == "RAIL_EXEC", failure.error.code == RemoteAppExecResult.notInAllowList {
            sshFallbackRoute = failure.launchSelection
        }
        fail(failure.error.title, failure.error.detail)
        return true
    }

    private func confirmLeavingDesktop() -> Bool {
        let alert = NSAlert()
        alert.messageText = "断开远程桌面并扫描？"
        alert.informativeText = "这台设备正在以整个桌面连接。扫描需要远程程序连接：桌面会话会断开，"
            + "打开的程序在 Windows 上继续运行；扫描完自动断开。"
        alert.addButton(withTitle: "断开并扫描")
        alert.addButton(withTitle: "取消")
        NSApp.activate()
        return alert.runModal() == .alertFirstButtonReturn
    }

    static func describe(_ error: Error) -> String {
        if let error = error as? RemoteAppError { return error.message }
        if let error = error as? EngineControlError, error == .rejected {
            return "会话引擎没有接受这个请求。这台电脑可能不允许驱动器重定向，或者第一个远程程序还没有打开。"
        }
        return error.localizedDescription
    }
}
