import AppKit
import SoleilCore

/// Mac programs as their own windows here (crop mode). The Mac's RDP servers have no
/// RemoteApp, so Soleil opens a desktop session the size of this Mac's usable screen with its
/// window hidden, opens the program over SSH (`open -b`), follows its windows with
/// `MacWindows.trackScript` and has the engine show each one as a borderless window
/// (`crop-windows`). One run per device; later programs join the running session.
@Observable
@MainActor
final class MacAppSessions {
    @ObservationIgnored private var runs: [UUID: MacAppRun] = [:]
    /// Pixels per point the device's Mac draws the session at (ProRDP without HiDPI: 1),
    /// learned from the first reading so later sessions start right.
    @ObservationIgnored private var learnedDensity: [UUID: Double] = [:]
    let library: DeviceListViewModel
    let coordinator: SessionCoordinator
    let hosts: RemoteHosts
    /// Devices set to 画面流 open their programs here instead.
    @ObservationIgnored let streams: MacStreams

    init(library: DeviceListViewModel, coordinator: SessionCoordinator, hosts: RemoteHosts) {
        self.library = library
        self.coordinator = coordinator
        self.hosts = hosts
        streams = MacStreams(library: library, hosts: hosts)
        coordinator.cropFocus = { [weak self] profileID, window in self?.runs[profileID]?.focused(window) }
        coordinator.cropConnected = { [weak self] profileID in self?.adopt(profileID) }
    }

    /// A crop session connected with nobody following it (a retry from the error sheet, a
    /// recovery, or a run that stopped waiting): follow the device's last programs again, so the
    /// session never runs without windows.
    private func adopt(_ profileID: UUID) {
        if let run = runs[profileID], !run.isFinished { return }
        guard let apps = runs[profileID]?.apps, !apps.isEmpty else {
            coordinator.disconnect(profileID)
            return
        }
        let run = MacAppRun(profileID: profileID, apps: apps, owner: self)
        runs[profileID] = run
        run.start()
    }

    /// Where "打开 Mac 程序" shows: devices known to run macOS, and Mac-icon devices of unknown
    /// system. Needs an SSH server (the program is opened and followed over SSH).
    static func offersMacApps(_ profile: ConnectionProfile) -> Bool {
        guard BetaFeatures.remotePrograms else { return false }
        switch profile.remoteSystem {
        case .macOS: return true
        case nil: return isMacIcon(profile.iconID)
        default: return false
        }
    }

    static func isMacIcon(_ iconID: String) -> Bool { ["macmini", "macstudio"].contains(iconID) }

    func open(_ app: MacApp, on profileID: UUID) {
        guard MacAppCatalog.openScript(app.bundleID) != nil else {
            Self.alert("无法打开“\(app.displayName)”", "程序标识“\(app.bundleID)”不能用。重新扫描后再添加。")
            return
        }
        guard let profile = library.profile(id: profileID), profile.tunnel.isConfigured else {
            Self.alert("无法打开“\(app.displayName)”", "Mac 程序要经 SSH 打开和跟踪窗口。先在“编辑连接”的 SSH 页设置服务器。")
            return
        }
        // Crop mode is retired: programs open as windows of their own (`MacStreams`).
        streams.open(app, on: profileID)
    }

    /// The former crop-mode start, kept until its code is removed.
    private func openCropped(_ app: MacApp, on profileID: UUID, profile: ConnectionProfile) {
        if let run = runs[profileID], !run.isFinished, coordinator.isCropSession(profileID) {
            run.add(app)
            coordinator.bringToFront(profileID)
            return
        }
        guard coordinator.hasActivity(for: profileID) else {
            start([app], on: profileID, profile: profile)
            return
        }
        if coordinator.isCropSession(profileID) || coordinator.cropLaunches[profileID] != nil {
            Self.alert("Mac 程序还在连接", "连上之后再打开“\(app.displayName)”。")
            return
        }
        let alert = NSAlert()
        alert.messageText = "断开远程桌面并打开“\(app.displayName)”？"
        alert.informativeText = "这台设备正在以整个桌面连接。Mac 程序要用单独的连接：现在的会话会断开，"
            + "打开的程序在 Mac 上继续运行。"
        alert.addButton(withTitle: "断开并打开")
        alert.addButton(withTitle: "取消")
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        coordinator.disconnect(profileID)
        Task { [weak self] in
            let deadline = ContinuousClock.now + .seconds(15)
            while let self, self.coordinator.hasActivity(for: profileID), ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(200))
            }
            guard let self, !self.coordinator.hasActivity(for: profileID) else { return }
            self.start([app], on: profileID, profile: profile)
        }
    }

    func forget(_ profileID: UUID) {
        streams.forget(profileID)
        runs.removeValue(forKey: profileID)?.cancel()
        learnedDensity[profileID] = nil
    }

    private func start(_ apps: [MacApp], on profileID: UUID, profile: ConnectionProfile) {
        runs.removeValue(forKey: profileID)?.cancel()
        let launch = launch(for: profile)
        let run = MacAppRun(profileID: profileID, apps: apps, owner: self)
        runs[profileID] = run
        coordinator.connect(profileID, crop: launch)
        run.start()
    }

    /// The Mac draws the session at `density` pixels per point, not the launch's: its windows
    /// would show at the wrong size, so the session opens again once at that density.
    func reopen(_ apps: [MacApp], on profileID: UUID, density: Double) {
        guard learnedDensity[profileID] == nil else { return }
        learnedDensity[profileID] = density
        runs.removeValue(forKey: profileID)?.cancel()
        coordinator.disconnect(profileID)
        Task { [weak self] in
            let deadline = ContinuousClock.now + .seconds(15)
            while let self, self.coordinator.hasActivity(for: profileID), ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(200))
            }
            guard let self, !self.coordinator.hasActivity(for: profileID),
                  let profile = self.library.profile(id: profileID) else { return }
            self.start(apps, on: profileID, profile: profile)
        }
    }

    /// The usable area of the screen with the main window (else the first), in SDL points (top
    /// left of the primary display), at the density the device's Mac draws at.
    func launch(for profile: ConnectionProfile) -> CropLaunch {
        let screen = NSApp.mainWindow?.screen ?? NSScreen.main ?? NSScreen.screens.first
        let primaryHeight = NSScreen.screens.first?.frame.height ?? screen?.frame.height ?? 900
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let density = learnedDensity[profile.id]
            ?? (profile.display.pixelDensity == .standard ? 1 : (screen?.backingScaleFactor ?? 2))
        return CropLaunch(visibleX: visible.minX, visibleY: primaryHeight - visible.maxY,
                          visibleWidth: visible.width, visibleHeight: visible.height, pixelsPerPoint: density)
    }

    static func alert(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "好")
        NSApp.activate()
        alert.runModal()
    }

    static func describe(_ error: RemoteHostError) -> String {
        switch error {
        case .notConfigured: return "没有设置 SSH 服务器。"
        case .needsPassword: return "SSH 需要密码。在“主机”窗口登录后再打开。"
        case .login(let failure): return failure.detail.isEmpty ? failure.title : failure.detail
        case .changed: return "SSH 设置刚刚改过。"
        case .cancelled: return "已取消。"
        case .command(let failure): return failure.message
        case .unknownSystem: return "认不出远程系统。"
        case .setup(let reason): return reason
        }
    }
}

/// One device's crop-mode session: the programs it follows and the tracker feeding the engine.
@MainActor
final class MacAppRun {
    let profileID: UUID
    private(set) var apps: [MacApp]
    private(set) var isFinished = false
    private unowned let owner: MacAppSessions
    private var task: Task<Void, Never>?
    private var stream: RemoteLineStream?
    private var restartTracking = false
    private var snapshot: MacWindowSnapshot?
    private var sent: [CropWindow]?
    private var lastRaise: ContinuousClock.Instant?
    private var trackingSince = ContinuousClock.now
    private var seenRunning = false
    private var stoppedSince: ContinuousClock.Instant?

    /// A program that never shows up running is given up after this long.
    static let launchGrace: Duration = .seconds(30)

    private var checkedDensity = false

    init(profileID: UUID, apps: [MacApp], owner: MacAppSessions) {
        self.profileID = profileID
        self.apps = apps
        self.owner = owner
    }

    private var coordinator: SessionCoordinator { owner.coordinator }
    private var host: RemoteHostModel { owner.hosts.model(for: profileID) }

    func start() {
        task = Task { [weak self] in
            await self?.run()
            self?.isFinished = true
            self?.task = nil
        }
    }

    func cancel() {
        task?.cancel()
        stream?.stop()
        isFinished = true
    }

    /// Another program in the running session: opened at once, followed from the next reading.
    func add(_ app: MacApp) {
        if !apps.contains(where: { $0.bundleID.caseInsensitiveCompare(app.bundleID) == .orderedSame }) {
            guard apps.count < MacWindows.maximumPrograms else {
                MacAppSessions.alert("同时打开的 Mac 程序太多了", "一个会话最多跟踪 \(MacWindows.maximumPrograms) 个程序。")
                return
            }
            apps.append(app)
            restartTracking = true
            stream?.stop()
        }
        Task { [weak self] in await self?.open(app, reportFailure: true) }
    }

    /// The engine's `crop-focus`: a click went to one of the windows. Clicks land on whatever is
    /// in front on the Mac, so a program that is not in front there is brought forward.
    func focused(_ window: UInt32) {
        guard let snapshot, let found = snapshot.windows.first(where: { $0.id == window }),
              found.layer == 0, snapshot.front != found.app, apps.indices.contains(found.app) else { return }
        if let lastRaise, lastRaise.duration(to: .now) < .milliseconds(700) { return }
        lastRaise = .now
        let app = apps[found.app]
        Task { [weak self] in await self?.open(app, reportFailure: false) }
    }

    // MARK: Running

    private func run() async {
        guard let session = await waitForSession() else { return }
        trackingSince = .now
        for app in apps where !Task.isCancelled {
            guard await open(app, reportFailure: true) else {
                if apps.count == 1 { coordinator.disconnect(profileID) }
                return
            }
        }
        var failures = 0
        while !Task.isCancelled, isCurrent(session.control) {
            let socket: (path: String, host: String)
            do {
                socket = try await host.controlSocket()
            } catch {
                guard isCurrent(session.control) else { return }
                failures += 1
                if failures >= 3 {
                    coordinator.disconnect(profileID)
                    MacAppSessions.alert("跟踪不到 Mac 上的窗口", MacAppSessions.describe(error))
                    return
                }
                try? await Task.sleep(for: .seconds(2))
                continue
            }
            restartTracking = false
            snapshot = nil
            let started = ContinuousClock.now
            let end = await track(over: socket, session: session)
            if restartTracking { continue }
            guard isCurrent(session.control), !Task.isCancelled else { return }
            if case .exited = end, started.duration(to: .now) > .seconds(10) {
                failures = 0
            } else {
                failures += 1
            }
            if failures >= 3 {
                coordinator.disconnect(profileID)
                MacAppSessions.alert("跟踪不到 Mac 上的窗口", Self.describe(end))
                return
            }
            try? await Task.sleep(for: .seconds(1))
        }
    }

    /// The established crop session, or nil when the connection did not come up (the main
    /// window says why) or was cancelled. No deadline: the connection has its own timeouts, and
    /// a password sheet waits for the user. Quiet is counted in checks, not time, since a
    /// keychain prompt holds the main thread; a session that connects later is adopted.
    private func waitForSession() async -> (control: EngineControlServer, launch: CropLaunch)? {
        var quietChecks = 0
        while !Task.isCancelled {
            if let session = coordinator.cropSession(for: profileID) { return session }
            if coordinator.hasActivity(for: profileID) || isAskingForPassword {
                if coordinator.hasActivity(for: profileID), !coordinator.isCropSession(profileID),
                   coordinator.cropLaunches[profileID] == nil {
                    return nil
                }
                quietChecks = 0
            } else {
                quietChecks += 1
                if quietChecks >= 10 { return nil }
            }
            try? await Task.sleep(for: .milliseconds(300))
        }
        return nil
    }

    private var isAskingForPassword: Bool {
        if case let .password(request) = coordinator.activeSheet { return request.profileID == profileID }
        return false
    }

    private func isCurrent(_ control: EngineControlServer) -> Bool {
        coordinator.isCropSession(profileID, control: control)
    }

    /// `open -b` over SSH: opens the program, or brings it to the front.
    @discardableResult
    private func open(_ app: MacApp, reportFailure: Bool) async -> Bool {
        guard let script = MacAppCatalog.openScript(app.bundleID) else { return false }
        do {
            let output = try await host.run(script, timeout: .seconds(20))
            guard output.status == 0 else {
                if reportFailure {
                    let detail = output.stderr.last.map { "open 说：\($0)" } ?? "open 退出码 \(output.status)。"
                    MacAppSessions.alert("Mac 没有打开“\(app.displayName)”", "程序可能被删掉或移动了。" + detail)
                }
                return false
            }
            return true
        } catch {
            if reportFailure, error != .cancelled {
                MacAppSessions.alert("Mac 没有打开“\(app.displayName)”", MacAppSessions.describe(error))
            }
            return false
        }
    }

    /// Follows the windows until the script ends, the session ends or a restart is asked for.
    private func track(over socket: (path: String, host: String),
                       session: (control: EngineControlServer, launch: CropLaunch)) async -> RemoteLineStream.End {
        guard let script = MacWindows.trackScript(bundleIDs: apps.map(\.bundleID)) else { return .stopped }
        let stream: RemoteLineStream
        do {
            stream = try RemoteLineStream(script, overControlSocket: socket.path, host: socket.host)
        } catch {
            return .connectionFailed(stderr: [error.localizedDescription])
        }
        self.stream = stream
        defer { self.stream = nil }
        let watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard let self, self.isCurrent(session.control) else {
                    stream.stop()
                    return
                }
            }
        }
        defer { watchdog.cancel() }
        await withTaskCancellationHandler {
            for await line in stream.lines {
                guard let snapshot = MacWindows.parse(line: line) else { continue }
                await receive(snapshot, session: session)
            }
        } onCancel: {
            stream.stop()
        }
        stream.stop()
        return await withCheckedContinuation { continuation in
            stream.onEnd { continuation.resume(returning: $0) }
        }
    }

    private func receive(_ snapshot: MacWindowSnapshot,
                         session: (control: EngineControlServer, launch: CropLaunch)) async {
        guard snapshot.running.count == apps.count else { return }
        self.snapshot = snapshot
        if snapshot.running.contains(true) {
            seenRunning = true
            stoppedSince = nil
        } else if seenRunning || trackingSince.duration(to: .now) > Self.launchGrace {
            // Every program quit on the Mac: the session has nothing left to show.
            if let since = stoppedSince {
                if since.duration(to: .now) > .milliseconds(1500) {
                    coordinator.disconnect(profileID)
                    return
                }
            } else {
                stoppedSince = .now
            }
        }
        let launch = session.launch
        if !checkedDensity, let display = snapshot.displays.first(where: {
            ($0.pw == launch.desktopWidth && $0.ph == launch.desktopHeight)
                || ($0.w == launch.desktopWidth && $0.h == launch.desktopHeight)
        }), display.w > 0 {
            checkedDensity = true
            let drawn = Double(display.pw) / Double(display.w)
            if abs(drawn * launch.placement.scale - 1) > 0.2 {
                owner.reopen(apps, on: profileID, density: drawn)
                return
            }
        }
        let windows = MacWindows.cropWindows(snapshot, desktopWidth: launch.desktopWidth,
                                             desktopHeight: launch.desktopHeight)
        guard windows != sent else { return }
        do {
            try await session.control.send(.cropWindows(placement: launch.placement, title: title, windows: windows),
                                           timeout: .seconds(5))
            sent = windows
        } catch {
            // The next reading (at most two seconds away) tries again.
        }
    }

    /// The windows' name in the Dock and the window switcher.
    private var title: String {
        if apps.count == 1, let app = apps.first { return app.displayName }
        return owner.library.profile(id: profileID)?.name ?? "Mac 程序"
    }

    private static func describe(_ end: RemoteLineStream.End) -> String {
        switch end {
        case .exited(let status): return "窗口跟踪脚本退出了（退出码 \(status)）。"
        case .connectionFailed(let stderr): return stderr.last ?? "SSH 连接断开了。"
        case .stopped: return "窗口跟踪停止了。"
        case .lineTooLong: return "窗口跟踪脚本输出了异常长的一行。"
        }
    }
}
