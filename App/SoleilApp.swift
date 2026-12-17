import AppKit
import SoleilCore
import SwiftUI

@main
struct SoleilApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Window("Soleil", id: AppDelegate.mainWindowID) {
            MainWindowView(appDelegate: appDelegate)
                .frame(minWidth: 720, minHeight: 440)
                .background { ReachabilityWindowObserver(monitor: appDelegate.reachability) }
                .environment(appDelegate.remoteHosts)
                .environment(appDelegate.tunnels)
                .environment(appDelegate.monitor)
                .environment(appDelegate.quickConnect)
                .environment(appDelegate.libraryFiles)
                .environment(appDelegate.remoteAppScans)
                .environment(appDelegate.macAppSessions)
                .environment(appDelegate.macAppScans)
                .environment(appDelegate.mainCommandTarget)
                .soleilAccentTint()
        }
        .defaultSize(width: 1000, height: 660)
        .commands {
            CommandGroup(replacing: .newItem) {
                NewConnectionCommand(coordinator: appDelegate.coordinator)
                QuickConnectCommand(quickConnect: appDelegate.quickConnect)
                LibraryFileCommands(files: appDelegate.libraryFiles)
            }
            CommandGroup(after: .textEditing) {
                DeviceSearchCommand()
            }
            CommandGroup(after: .toolbar) {
                ToolCommands()
                Divider()
                DeviceLayoutCommands()
                Divider()
                PerformanceMonitorCommand(coordinator: appDelegate.coordinator)
                SessionQualityCommand(coordinator: appDelegate.coordinator)
                KeyboardModeMenu(coordinator: appDelegate.coordinator)
                SessionSwitchMenu(switcher: appDelegate.sessionSwitcher)
            }
            CommandMenu("设备") {
                DeviceCommands(monitor: appDelegate.reachability, mainWindow: appDelegate.mainCommandTarget)
            }
            CommandMenu("会话") {
                FileSessionCommands(coordinator: appDelegate.coordinator)
            }
            CommandMenu("终端") {
                TerminalCommands(workspace: appDelegate.terminals)
            }
        }

        WindowGroup("终端", id: AppDelegate.terminalWindowID, for: UUID.self) { $windowID in
            if let windowID {
                TerminalWindowView(windowID: windowID, workspace: appDelegate.terminals, notebook: appDelegate.notebook)
                    .frame(minWidth: 480, minHeight: 280)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 860, height: 560)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        WindowGroup("SSH 文件", id: AppDelegate.sshFilesWindowID, for: SSHFileWindowKey.self) { $key in
            if let key {
                SSHFileBrowserWindow(key: key, tool: appDelegate.sshTool, browsers: appDelegate.fileBrowsers,
                                     terminals: appDelegate.terminals)
                    .environment(appDelegate.remoteHosts)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 1040, height: 620)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        WindowGroup("日志", id: AppDelegate.logWindowID, for: LogTarget.self) { $target in
            if let target {
                LogWindow(target: target, tool: appDelegate.sshTool)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 860, height: 520)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        WindowGroup("文件", id: AppDelegate.filesWindowID, for: UUID.self) { $profileID in
            if let profileID {
                FileBrowserWindow(profileID: profileID, browsers: appDelegate.fileBrowsers,
                                  library: appDelegate.library, coordinator: appDelegate.coordinator)
                    .environment(appDelegate.remoteHosts)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 1040, height: 620)
        // Reopening at launch would log in to every SSH server at once.
        .restorationBehavior(.disabled)
        // Links and files go to the app delegate, never to a new window.
        .handlesExternalEvents(matching: [])

        WindowGroup("主机", id: AppDelegate.hostWindowID, for: UUID.self) { $profileID in
            if let profileID {
                RemoteHostWindow(profileID: profileID, hosts: appDelegate.remoteHosts, library: appDelegate.library,
                                 coordinator: appDelegate.coordinator, fileBrowsers: appDelegate.fileBrowsers)
                    .environment(appDelegate.remoteHosts)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 620, height: 680)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        WindowGroup("远程程序", id: AppDelegate.remoteAppGridWindowID, for: UUID.self) { $profileID in
            if let profileID {
                RemoteAppGridWindow(profileID: profileID, library: appDelegate.library,
                                    coordinator: appDelegate.coordinator, scans: appDelegate.remoteAppScans)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 520, height: 600)
        .windowResizability(.contentMinSize)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        WindowGroup("扫描远程程序", id: AppDelegate.remoteAppScanWindowID, for: UUID.self) { $profileID in
            if let profileID {
                RemoteAppScanWindow(profileID: profileID, scans: appDelegate.remoteAppScans)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 580, height: 620)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        WindowGroup("扫描 Mac 程序", id: AppDelegate.macAppScanWindowID, for: UUID.self) { $profileID in
            if let profileID {
                MacAppScanWindow(profileID: profileID, scans: appDelegate.macAppScans)
                    .soleilAccentTint()
            }
        }
        .defaultSize(width: 540, height: 620)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        WindowGroup("性能监视器", id: AppDelegate.performanceWindowID, for: PerformanceDestination.self) { $destination in
            Group { switch destination {
            case .session(let profileID, let sessionID):
                PerformanceDiagnosticsWindow(profileID: profileID, sessionID: sessionID,
                    profile: appDelegate.library.profile(id: profileID),
                    coordinator: appDelegate.coordinator, hud: appDelegate.performanceHUD)
            case .history(let profileID):
                let profile = appDelegate.library.profile(id: profileID)
                let routeNames = Dictionary((profile?.routes ?? []).map { ($0.id, $0.name) },
                                            uniquingKeysWith: { first, _ in first })
                PerformanceHistoryView(profileID: profileID,
                    profileName: profile?.name ?? "远程设备",
                    store: appDelegate.coordinator.metrics.store, routeNames: routeNames)
            case nil:
                ContentUnavailableView("没有选择会话", systemImage: "chart.xyaxis.line")
            } }
            .soleilAccentTint()
        }
        .defaultSize(width: SoleilTheme.monitorDefaultSize.width, height: SoleilTheme.monitorDefaultSize.height)
        .restorationBehavior(.disabled)
        .handlesExternalEvents(matching: [])

        Settings {
            SettingsView(coordinator: appDelegate.coordinator, sshTool: appDelegate.sshTool,
                         notebook: appDelegate.notebook)
                .environment(appDelegate.connectionSync)
                .environment(appDelegate.libraryFiles)
                .soleilAccentTint()
        }
    }
}

/// ⌘N: reopens the main window if it was closed, then opens the editor.
private struct NewConnectionCommand: View {
    let coordinator: SessionCoordinator
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Button("新建连接…") {
            openWindow(id: AppDelegate.mainWindowID)
            coordinator.newConnection()
        }
        .keyboardShortcut("n")
    }
}

private struct PerformanceProfileFocusKey: FocusedValueKey {
    typealias Value = UUID
}

extension FocusedValues {
    var performanceProfileID: UUID? {
        get { self[PerformanceProfileFocusKey.self] }
        set { self[PerformanceProfileFocusKey.self] = newValue }
    }
}

private struct PerformanceMonitorCommand: View {
    let coordinator: SessionCoordinator
    @FocusedValue(\.performanceProfileID) private var focusedProfile

    private var targetProfile: UUID? { focusedProfile ?? coordinator.activeProfiles.first?.id }

    var body: some View {
        Button("性能监视器") {
            if let targetProfile { coordinator.openPerformanceMonitor?(targetProfile) }
        }
        .keyboardShortcut("p", modifiers: [.option, .command])
        .disabled(targetProfile == nil)
    }
}

private struct SessionQualityCommand: View {
    let coordinator: SessionCoordinator
    @FocusedValue(\.performanceProfileID) private var focusedProfile

    var body: some View {
        if let profileID = focusedProfile ?? coordinator.activeProfiles.first?.id {
            SessionQualityMenu(coordinator: coordinator, profileID: profileID)
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    static let mainWindowID = "main"
    /// One SFTP window per connection, keyed by the connection's id.
    static let filesWindowID = "files"
    static let performanceWindowID = "performance"
    /// Host info, power and rescue of one connection's SSH server.
    static let hostWindowID = "host"
    /// "扫描 Windows 上的程序", keyed by the connection's id.
    static let remoteAppScanWindowID = "remoteapp-scan"
    static let remoteAppGridWindowID = "remoteapp-grid"
    /// "扫描 Mac 上的程序", keyed by the connection's id.
    static let macAppScanWindowID = "macapp-scan"
    /// SSH tool: terminal windows keyed by `TerminalWindowModel.id`, file windows keyed by Host alias.
    static let terminalWindowID = "ssh-terminal"
    static let sshFilesWindowID = "ssh-files"
    static let logWindowID = "log"

    let library: DeviceListViewModel
    let coordinator: SessionCoordinator
    let fileBrowsers: FileBrowsers
    let performanceHUD: PerformanceHUD
    private let keyboardModeNotice = KeyboardModeNotice()
    /// MCP: desktops shared with local AI clients (`soleil-mcp`).
    private(set) lazy var aiShares = AIShareController(coordinator: coordinator)
    private lazy var clipPasteNotice = ClipPasteNotice { [weak self] engineID, job in
        self?.coordinator.cancelClipTransfer(job, engine: engineID)
    }
    private lazy var reconnectNotice = ReconnectNotice(coordinator: coordinator)
    let sessionSwitcher: SessionSwitcher
    let reachability: ReachabilityMonitor
    let remoteHosts: RemoteHosts
    let remoteAppScans: RemoteAppScans
    let macAppSessions: MacAppSessions
    let macAppScans: MacAppScans
    let sleepGuard: SleepGuard
    let sshClipboard: SSHClipboardBridge
    let quickConnect: QuickConnectModel
    let connectionSync: ConnectionSync
    let libraryFiles: LibraryFiles
    /// The 设备 menu's target while Soleil is in the background.
    let mainCommandTarget = MainWindowCommandTarget()
    /// The SSH tool: hosts, terminals and the notebook.
    let sshTool: SSHToolModel
    let terminals: TerminalWorkspace
    let notebook: NotebookModel
    let tunnels: SSHTunnelManager
    let monitor: HostMonitorModel
    let containers: ContainersModel
    /// Opens the SSH file window of an alias (set by the main window, which has `openWindow`).
    var showSSHFilesWindow: ((String) -> Void)?
    /// Brings one open SSH file window forward.
    var showSSHFileWindowKey: ((SSHFileWindowKey) -> Void)?
    let jobs: BackgroundJobsModel
    let sshAgent: SSHAgentController
    /// SSH tool pages beyond 主机, by section.
    var sshPages: [MainPage: AnyView] {
        [.tunnels: AnyView(TunnelsPage(manager: tunnels)),
         .monitor: AnyView(MonitorPage(monitor: monitor, containers: containers)),
         .containers: AnyView(ContainersPage(model: containers, monitor: monitor)),
         .notebook: AnyView(NotebookPage(notebook: notebook, tool: sshTool)),
         .keys: AnyView(SSHKeysPage(model: sshTool)),
         .activity: AnyView(ActivityPage(recorder: ActivityRecorder.shared))]
    }

    /// Logs in to the host first (so the browser shares that login), then shows its file window.
    func openSSHFiles(_ alias: String, path: String?) {
        if let path { sshTool.pendingFilePaths[alias] = path }
        Task {
            _ = try? await sshTool.connection(alias).controlSocket()
            showSSHFilesWindow?(alias)
        }
    }
    private var menuBar: MenuBarController?

    override init() {
        LegacyDataMigration.runIfNeeded()
        let library = DeviceListViewModel()
        let startupPasswords = StartupSavedPasswords.shared
        let passwords = startupPasswords.passwords
        let coordinator = SessionCoordinator(library: library, savedPasswords: passwords,
                                             passwordUnlock: SavedPasswordUnlock.shared,
                                             preparingSavedPasswords: { startupPasswords.preparation })
        self.library = library
        self.coordinator = coordinator
        let sshTool = SSHToolModel(library: library, secretStore: passwords.store)
        self.sshTool = sshTool
        terminals = TerminalWorkspace(tool: sshTool)
        notebook = NotebookModel(secretStore: passwords.store)
        tunnels = SSHTunnelManager(tool: sshTool)
        monitor = HostMonitorModel(tool: sshTool)
        containers = ContainersModel(tool: sshTool, terminals: terminals, tunnels: tunnels)
        jobs = BackgroundJobsModel(tool: sshTool)
        sshAgent = SSHAgentController(tool: sshTool, containers: containers, tunnels: tunnels, jobs: jobs)
        performanceHUD = PerformanceHUD(coordinator: coordinator)
        sessionSwitcher = SessionSwitcher(coordinator: coordinator)
        let hostsRef = WeakHolder<RemoteHosts>()
        let fileBrowsers = FileBrowsers(environment: FileBrowserEnvironment(
            profile: { library.profile(id: $0) ?? sshTool.fileProfile(id: $0) },
            sharedControlPath: { coordinator.sharedSSHControlPath(for: $0) ?? sshTool.fileControlPath(id: $0) },
            savedPasswords: passwords,
            unlockSavedPassword: { id, device, unattended in
                await startupPasswords.preparation?.value
                guard !Task.isCancelled else { return false }
                return await SavedPasswordUnlock.allowsRead(id, device: device, unattended: unattended)
            },
            yieldSession: { TransferYieldSource.session(for: $0, library: library, coordinator: coordinator) },
            speedTest: { await TransferYieldSource.speedTest(for: $0, coordinator: coordinator) },
            runCommand: { id, script, input, timeout in
                if let alias = sshTool.fileAlias(id: id) {
                    return try await sshTool.connection(alias).run(script, input: input, timeout: timeout,
                                                                   outputLimit: 32 << 20)
                }
                guard let hosts = hostsRef.value else { throw RemoteCommandError.connectionFailed(stderr: []) }
                do {
                    return try await hosts.model(for: id).run(script, input: input, timeout: timeout,
                                                              outputLimit: 32 << 20)
                } catch {
                    throw FileBrowserModel.ToolError.command((error as? RemoteHostError)?.fileToolMessage ?? error.localizedDescription)
                }
            },
            copyTargets: {
                sshTool.records.map { (sshTool.fileID($0.alias), $0.alias) }
                    + library.profiles.filter(\.tunnel.isConfigured).map { ($0.id, $0.name) }
            },
            followLog: { id, path in
                guard let alias = sshTool.fileAlias(id: id), let open = LogWindows.open else { return false }
                open(LogTarget(alias: alias, path: path, title: nil))
                return true
            },
            canFollowLog: { sshTool.fileAlias(id: $0) != nil }))
        self.fileBrowsers = fileBrowsers
        let reachability = ReachabilityMonitor()
        self.reachability = reachability
        coordinator.reachability = reachability
        let remoteHosts = RemoteHosts(environment: RemoteHostEnvironment(
            profile: { library.profile(id: $0) },
            sharedControlPath: { coordinator.sharedSSHControlPath(for: $0) },
            savedPasswords: passwords,
            unlockSavedPassword: { id, device, unattended in
                await startupPasswords.preparation?.value
                guard !Task.isCancelled else { return false }
                return await SavedPasswordUnlock.allowsRead(id, device: device, unattended: unattended)
            },
            updateProfile: { library.update($0) },
            hasSession: { coordinator.status(of: $0) != nil },
            activeTransfers: { fileBrowsers.activeTransferCount(for: $0) },
            cancelTransfers: { fileBrowsers.cancelTransfers(for: $0) },
            connect: { coordinator.connect($0) },
            disconnect: { coordinator.disconnect($0) },
            refreshReachability: { reachability.refresh() }))
        self.remoteHosts = remoteHosts
        hostsRef.value = remoteHosts
        reachability.remoteListening = { [weak remoteHosts] profile in
            await remoteHosts?.remoteDesktopListening(for: profile)
        }
        let remoteAppScans = RemoteAppScans(library: library, coordinator: coordinator, hosts: remoteHosts)
        self.remoteAppScans = remoteAppScans
        let macAppSessions = MacAppSessions(library: library, coordinator: coordinator, hosts: remoteHosts)
        self.macAppSessions = macAppSessions
        let macAppScans = MacAppScans(library: library, coordinator: coordinator, hosts: remoteHosts)
        self.macAppScans = macAppScans
        sleepGuard = SleepGuard(coordinator: coordinator, fileBrowsers: fileBrowsers, library: library)
        sshClipboard = SSHClipboardBridge(coordinator: coordinator, hosts: remoteHosts)
        quickConnect = QuickConnectModel(library: library, coordinator: coordinator) { [weak remoteHosts] id in
            fileBrowsers.forget(id)
            remoteHosts?.forget(id)
            remoteAppScans.forget(id)
            macAppScans.forget(id)
            macAppSessions.forget(id)
        }
        connectionSync = ConnectionSync(library: library)
        libraryFiles = LibraryFiles(library: library, coordinator: coordinator)
        super.init()
        coordinator.onSessionDrop = { [weak self] in self?.receiveSessionDrop(profile: $0, files: $1) }
        coordinator.onControlHotkey = { [weak self] profileID, key in
            if key == .hud {
                self?.performanceHUD.toggle(for: profileID)
            } else if key == .aiShare {
                self?.aiShares.toggle(profileID)
            } else if key == .aiControl {
                self?.aiShares.toggleControl(profileID)
            } else if key == .aiStop {
                self?.aiShares.stopControl(profileID)
            } else {
                self?.sessionSwitcher.handle(key, from: profileID)
            }
        }
        coordinator.metrics.onKeyboardModeChange = { [weak self] snapshot in
            self?.keyboardModeNotice.show(snapshot)
        }
        coordinator.onClipTransfer = { [weak self] engineID, name, transfer in
            self?.clipPasteNotice.consume(transfer, session: engineID, sessionName: name)
        }
        coordinator.onClipTransfersEnded = { [weak self] engineID in
            self?.clipPasteNotice.sessionEnded(engineID)
        }
        coordinator.onStatusChange = { [weak self] profileID, status in
            self?.reconnectNotice.update(status, for: profileID)
            if status == .connected { self?.aiShares.autoShare(profileID) }
        }
        coordinator.onLiveSessionChanged = { [weak self] profileID in
            self?.aiShares.liveSessionChanged(profileID)
        }
        coordinator.onAIUserInput = { [weak self] profileID in
            self?.aiShares.userInput(profileID)
        }
        aiShares.detectedSystem = { [weak self] id in self?.remoteHosts.system(for: id) }
        aiShares.sshAgent = sshAgent
        SSHAgentController.current = sshAgent
        BackgroundJobsModel.current = jobs
        sshAgent.onChange = { [weak self] in self?.aiShares.onChange?() }
        aiShares.start()
        library.load()
        coordinator.remoteAppDock = RemoteAppDock(coordinator: coordinator)
        AWDLLowLatencyController.shared.start { [weak coordinator] in coordinator?.hasRunningSessions ?? false }
        connectionSync.startIfEnabled()
        sleepGuard.start()
        sshClipboard.start()
        let menuBar = MenuBarController(library: library, coordinator: coordinator, reachability: reachability,
                                        quickConnect: quickConnect, aiShares: aiShares)
        self.menuBar = menuBar
        menuBar.tunnels = tunnels
        coordinator.startToolTunnels = { [weak tunnels] profile in tunnels?.ensureTunnels(for: profile) }
        menuBar.start()
        tunnels.startAutomatic()
        monitor.start()
        MonitorSummary.monitor = monitor
        DeviceLinks.shared = DeviceLinks(library: library, coordinator: coordinator)
        DeviceLinks.shared?.openSSH = { [weak self] action, alias in
            guard let self, self.sshTool.record(alias) != nil else { return false }
            UserDefaults.standard.set(MainPage.sshHosts.rawValue, forKey: MainPage.settingsKey)
            NSApp.activate()
            if action == .terminal { self.terminals.open(alias) } else { self.openSSHFiles(alias, path: nil) }
            return true
        }
        DeviceLinks.shared?.keepShortcutsCurrent()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        StartupSavedPasswords.shared.prepare(profiles: library.profiles,
                                              verificationEnabled: SavedPasswordUnlock.shared.isEnabled)
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        let documents = OpenedRDPDocument.read(urls)
        let event = NSAppleEventManager.shared().currentAppleEvent
        let trustedFinder = !documents.isEmpty && OpenedRDPDocument.isFromFinder(event)
        let sender = DeviceLinks.currentEventSender()
        libraryFiles.openRDP(documents, trustedFinder: trustedFinder)
        for url in urls where SoleilLink.acceptedSchemes.contains(url.scheme?.lowercased() ?? "") {
            if url.host?.lowercased() == "remoteapp" {
                coordinator.remoteAppDock?.acceptColdURL(url, sender: sender)
            } else {
                DeviceLinks.shared?.open(url, from: sender)
            }
        }
    }

    private enum DockCommand: Int, CaseIterable {
        case ctrlAltDel, text, fullscreen, screenshot, shareWithAI, allowAIControl, stopAI, performance, saveDevice, disconnect

        var title: String {
            switch self {
            case .ctrlAltDel: return "发送 Ctrl+Alt+Del"
            case .text: return "发送文本…"
            case .fullscreen: return "切换全屏"
            case .screenshot: return "截图"
            case .shareWithAI: return "Agent 分享画面"
            case .allowAIControl: return "允许 Agent 操作此会话"
            case .stopAI: return "立即停止 Agent 操作"
            case .performance: return "性能监视器"
            case .saveDevice: return "存为设备…"
            case .disconnect: return "断开连接"
            }
        }
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let profiles = coordinator.activeProfiles
        guard !profiles.isEmpty else { return nil }
        let menu = NSMenu()
        for profile in profiles {
            let item = NSMenuItem(title: profile.name, action: nil, keyEquivalent: "")
            let commands = NSMenu(title: profile.name)
            commands.autoenablesItems = false
            for command in DockCommand.allCases {
                if command == .saveDevice, !coordinator.canSaveFileSession(profile.id) { continue }
                if command == .stopAI, !aiShares.allowsControl(profile.id) { continue }
                let entry = NSMenuItem(title: command.title, action: #selector(handleDockCommand(_:)), keyEquivalent: "")
                entry.target = self
                entry.tag = command.rawValue
                entry.representedObject = profile.id.uuidString
                switch command {
                case .performance:
                    entry.isEnabled = coordinator.openPerformanceMonitor != nil && !coordinator.isDocumentSession(profile.id)
                case .saveDevice, .disconnect: entry.isEnabled = true
                case .shareWithAI:
                    let shared = aiShares.isShared(profile.id)
                    entry.state = shared ? .on : .off
                    entry.isEnabled = shared || aiShares.canShare(profile.id)
                    if !shared && !entry.isEnabled {
                        entry.toolTip = "仅已连接的桌面会话"
                    }
                case .allowAIControl:
                    let allowed = aiShares.allowsControl(profile.id)
                    entry.state = allowed ? .on : .off
                    entry.isEnabled = allowed || aiShares.canShare(profile.id)
                case .stopAI: entry.isEnabled = true
                default:
                    entry.isEnabled = coordinator.canControl(profile.id)
                    if !entry.isEnabled { entry.toolTip = "仅已连接的内置引擎支持" }
                }
                commands.addItem(entry)
            }
            commands.addItem(.separator())
            commands.addItem(qualityDockItem(for: profile.id))
            commands.addItem(keyboardModeDockItem(for: profile.id))
            if profile.tunnel.isConfigured { commands.addItem(powerDockItem(for: profile.id)) }
            item.submenu = commands
            menu.addItem(item)
        }
        return menu
    }

    private func qualityDockItem(for profileID: UUID) -> NSMenuItem {
        let quality = NSMenuItem(title: "画质", action: nil, keyEquivalent: "")
        quality.isEnabled = coordinator.canChangeQuality(for: profileID)
        let choices = NSMenu(title: quality.title)
        for (index, preset) in QualityPreset.allCases.enumerated() {
            let item = NSMenuItem(title: preset.title, action: #selector(handleDockQuality(_:)), keyEquivalent: "")
            item.target = self
            item.tag = index
            item.state = coordinator.selectedQualityPreset(for: profileID) == preset ? .on : .off
            item.representedObject = profileID.uuidString
            choices.addItem(item)
        }
        if let notice = coordinator.powerQualityReconnectNotice(for: profileID) {
            choices.addItem(.separator())
            let item = NSMenuItem(title: notice, action: #selector(handleDockPowerQuality(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = profileID.uuidString
            choices.addItem(item)
        }
        quality.submenu = choices
        return quality
    }

    private func powerDockItem(for profileID: UUID) -> NSMenuItem {
        let power = NSMenuItem(title: "电源", action: nil, keyEquivalent: "")
        let choices = NSMenu(title: power.title)
        for action in RemotePowerAction.available(on: remoteHosts.system(for: profileID)) {
            let item = NSMenuItem(title: action.title + "…", action: #selector(handleDockPower(_:)), keyEquivalent: "")
            item.target = self
            item.identifier = NSUserInterfaceItemIdentifier(action.rawValue)
            item.representedObject = profileID.uuidString
            choices.addItem(item)
        }
        power.submenu = choices
        return power
    }

    @objc private func handleDockPower(_ item: NSMenuItem) {
        guard let key = item.representedObject as? String, let profileID = UUID(uuidString: key),
              let raw = item.identifier?.rawValue, let action = RemotePowerAction(rawValue: raw) else { return }
        NSApp.activate()
        remoteHosts.show(profileID, request: .power(action))
    }

    @objc private func handleDockQuality(_ item: NSMenuItem) {
        guard let key = item.representedObject as? String, let profileID = UUID(uuidString: key),
              QualityPreset.allCases.indices.contains(item.tag) else { return }
        coordinator.setQualityPreset(QualityPreset.allCases[item.tag], for: profileID)
    }

    @objc private func handleDockPowerQuality(_ item: NSMenuItem) {
        guard let key = item.representedObject as? String, let profileID = UUID(uuidString: key) else { return }
        coordinator.reconnectForPowerQuality(profileID)
    }

    @objc private func handleDockCommand(_ item: NSMenuItem) {
        guard let key = item.representedObject as? String, let id = UUID(uuidString: key),
              let command = DockCommand(rawValue: item.tag) else { return }
        switch command {
        case .ctrlAltDel: coordinator.runControl(.ctrlAltDel, for: id)
        case .text: coordinator.showSendText(id)
        case .fullscreen: coordinator.runControl(.fullscreen(.toggle), for: id)
        case .screenshot: coordinator.captureSession(id)
        case .shareWithAI: aiShares.toggle(id)
        case .allowAIControl: aiShares.toggleControl(id)
        case .stopAI: aiShares.stopControl(id)
        case .performance: coordinator.openPerformanceMonitor?(id)
        case .saveDevice: coordinator.saveFileSession(id)
        case .disconnect: coordinator.disconnect(id)
        }
    }

    private func receiveSessionDrop(profile: ConnectionProfile, files: [URL]) {
        switch profile.sessionDropDestination {
        case .desktop, .downloads:
            guard profile.tunnel.isConfigured else {
                showSessionDropSettings(profile)
                return
            }
            let browser = fileBrowsers.model(for: profile.id)
            if profile.sessionDropDestination == .desktop { browser.uploadToRemoteDesktop(files) }
            else { browser.uploadToRemoteDownloads(files) }
            coordinator.openSessionFileWindow?(profile.id)
        case .transferFolder:
            guard profile.devices.transferFolder else {
                showSessionDropSettings(profile)
                return
            }
            Task {
                do {
                    try await Task.detached {
                        let directory = try TransferFolder.prepare(for: profile)
                        try TransferFolder.copy(files, into: directory)
                    }.value
                    library.storageMessage = "已放入 \\\\tsclient\\Soleil"
                } catch {
                    library.storageMessage = error.localizedDescription
                }
                coordinator.openDeviceWindow?()
            }
        }
    }

    private func showSessionDropSettings(_ profile: ConnectionProfile) {
        NSApp.activate()
        let alert = NSAlert()
        alert.messageText = "请先设置会话文件的保存位置"
        alert.informativeText = "上传到远程桌面或下载文件夹需要 SSH。也可以在「设备与文件夹」开启 Soleil 中转文件夹。"
        alert.addButton(withTitle: "去设置")
        alert.addButton(withTitle: "关闭")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        coordinator.openDeviceWindow?()
        coordinator.edit(profile.id)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Self.forgetIdleSessionHelper()
    }

    func applicationWillTerminate(_ notification: Notification) {
        macAppSessions.streams.stopAll()
        terminals.closeAll()
        tunnels.stopAll()
        monitor.stopAll()
        sshTool.stopAll()
        aiShares.stop()
        AWDLLowLatencyController.shared.restoreBeforeQuit()
    }

    /// The nested engine checks itself in with LaunchServices whenever it runs as a foreground app, which makes
    /// launchers list it beside Soleil. While no copy runs, drop that record; the next session re-registers it.
    /// Dock proxy bundles live elsewhere and are untouched.
    static func forgetIdleSessionHelper() {
        guard NSRunningApplication.runningApplications(withBundleIdentifier: "io.github.leoing7.soleil.Session").isEmpty
        else { return }
        let helper = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers", isDirectory: true)
            .appendingPathComponent(EngineLocator.helperAppName, isDirectory: true)
        guard FileManager.default.fileExists(atPath: helper.path) else { return }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/System/Library/Frameworks/CoreServices.framework/Frameworks/"
            + "LaunchServices.framework/Support/lsregister")
        process.arguments = ["-u", helper.path]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try? process.run()
    }

    /// Closing the device window must not end running sessions. Y9: with 没有会话和传输时退出,
    /// an idle app quits.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        CloseWindowAction.current == .quitWhenIdle && !coordinator.hasRunningSessions
            && fileBrowsers.activeTransferCount == 0
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let sessions = coordinator.hasRunningSessions ? coordinator.runningSessionCount : 0
        let transfers = fileBrowsers.activeTransferCount
        guard sessions > 0 || transfers > 0 else {
            coordinator.discardPendingFileConnections()
            coordinator.closeIdleSSHTunnelsForQuit()
            fileBrowsers.closeAll()
            remoteHosts.closeAll()
            sleepGuard.stop()
            Task {
                await coordinator.metrics.waitForFinishedSessions()
                NSApp.reply(toApplicationShouldTerminate: true)
            }
            return .terminateLater
        }
        let alert = NSAlert()
        alert.alertStyle = .warning
        var running: [String] = []
        if sessions > 0 { running.append("\(sessions) 个远程会话") }
        if transfers > 0 { running.append("\(transfers) 个文件传输") }
        alert.messageText = "仍有 " + running.joined(separator: "和 ") + "在进行"
        alert.informativeText = transfers > 0
            ? "退出 Soleil 会断开会话并中止传输，没传完的文件不会留下。"
            : "退出 Soleil 会同时断开这些会话。"
        alert.addButton(withTitle: transfers > 0 ? "中止并退出" : "断开并退出")
        alert.addButton(withTitle: "取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return .terminateCancel }
        // Give transfers time to remove their part files before closing the tunnels.
        Task {
            if transfers > 0 { await fileBrowsers.cancelAll(waitingUpTo: .seconds(5)) }
            fileBrowsers.closeAll()
            remoteHosts.closeAll()
            sleepGuard.stop()
            await coordinator.disconnectAllForQuit()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}

/// A reference filled in after both sides exist (init order).
final class WeakHolder<T: AnyObject> {
    weak var value: T?
}

extension RemoteHostError {
    /// For the file browser's tools.
    var fileToolMessage: String {
        switch self {
        case .notConfigured: "没有设置 SSH 服务器"
        case .needsPassword: "需要先登录 SSH：请在主机窗口输入密码后再试"
        case .login(let failure): failure.detail.isEmpty ? failure.title : failure.detail
        case .changed: "SSH 设置已更改"
        case .cancelled: "已取消"
        case .command(let error): error.message
        case .unknownSystem: "无法判断服务器的系统"
        case .setup(let message): message
        }
    }
}
