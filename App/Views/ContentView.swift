import SoleilCore
import SwiftUI

struct ContentView: View {
    let library: DeviceListViewModel
    @Bindable var coordinator: SessionCoordinator
    let fileBrowsers: FileBrowsers
    let reachability: ReachabilityMonitor
    /// The same machine in the SSH tool, and opening its terminal.
    var sshAlias: (UUID) -> String? = { _ in nil }
    var openTerminal: (String) -> Void = { _ in }
    @Environment(\.openWindow) private var openWindow
    @Environment(RemoteHosts.self) private var remoteHosts: RemoteHosts?
    @Environment(QuickConnectModel.self) private var quickConnect: QuickConnectModel?
    @Environment(LibraryFiles.self) private var libraryFiles: LibraryFiles?
    @Environment(RemoteAppScans.self) private var remoteAppScans: RemoteAppScans?
    @Environment(MacAppSessions.self) private var macAppSessions: MacAppSessions?
    @Environment(MacAppScans.self) private var macAppScans: MacAppScans?
    @Environment(MainWindowCommandTarget.self) private var mainCommandTarget: MainWindowCommandTarget?

    @State private var section: SidebarSection? = .all
    @State private var search = ""
    /// ⌘F.
    @FocusState private var searchFocused: Bool
    @State private var selection: Set<UUID> = []
    /// One confirmation for every selected device.
    @State private var pendingDeletions: [ConnectionProfile] = []
    @State private var deviceDiagnostics: DeviceDiagnosticRequest?
    /// "发现附近的设备", and the device picked there (its editor opens once the sheet closes).
    @State private var discovery = NearbyDiscovery()
    @State private var showsDiscovery = false
    @State private var discoveredDraft: ConnectionProfile?
    /// Bonjour only, while the device list is empty.
    @State private var emptyListDiscovery = NearbyDiscovery()
    @AppStorage("deviceInspector") private var showsInspector = false
    @AppStorage(AppSettingsKey.deviceLayout) private var layout: DeviceLayout = .grid
    @AppStorage(AppSettingsKey.deviceSort) private var deviceSort: DeviceSort = .name
    @AppStorage(AppSettingsKey.showsDeviceReachability)
    private var showsDeviceReachability = AppSettings.defaultShowsDeviceReachability

    private var currentSection: SidebarSection { section ?? .all }

    private enum DeviceDiagnosticRequest: Identifiable {
        case connect(ConnectionProfile, selection: SessionRouteSelection?)
        case export(ConnectionProfile, snapshot: SessionMetricsSnapshot?)

        var id: String {
            switch self {
            case .connect(let profile, _): "diagnostic-\(profile.id)"
            case .export(let profile, _): "export-\(profile.id)"
            }
        }
    }

    private var visibleProfiles: [ConnectionProfile] {
        var profiles = library.profiles(in: currentSection, matching: search)
        if currentSection == .online { profiles = profiles.filter(isOnline) }
        // The grid follows the 排序 menu; the table sorts by its own headers.
        return layout == .grid ? deviceSort.sorted(profiles, isOnline: isOnline) : profiles
    }

    /// Y7.
    private func isOnline(_ profile: ConnectionProfile) -> Bool {
        reachability.latestStatus(for: profile.id)?.appearsOnline == true
    }

    private var reachabilityInputs: ReachabilityMonitor.Inputs {
        let profiles = library.profiles
        let sessions = profiles.compactMap { profile in
            coordinator.status(of: profile.id).map { (profile.id, $0) }
        }
        return .init(profiles: profiles, sessions: Dictionary(sessions, uniquingKeysWith: { _, latest in latest }),
                     enabled: showsDeviceReachability)
    }

    var body: some View {
        detail
            .inspector(isPresented: $showsInspector) {
                inspector
                    .inspectorColumnWidth(min: 290, ideal: 330, max: 460)
            }
            .navigationTitle(MainPage.devices.title)
            .toolbar { toolbar }
        .onChange(of: reachabilityInputs, initial: true) { _, inputs in
            reachability.update(inputs)
        }
        .onChange(of: showsDeviceReachability) { _, shows in
            if !shows, section == .online { section = .all }
        }
        .focusedSceneValue(\.performanceProfileID, selection.count == 1 ? selection.first : nil)
        .focusedSceneValue(\.deviceCommandTarget, commandTarget)
        .onChange(of: commandTarget?.ids, initial: true) { mainCommandTarget?.target = commandTarget }
        .onDisappear { mainCommandTarget?.target = nil }
        .onChange(of: selection) { _, ids in
            if ids.count == 1, let id = ids.first { coordinator.prewarmSSH(for: id) }
        }
        .onChange(of: coordinator.wakePollRequest) { _, request in
            if let request { reachability.startWakePolling(for: request.profileID) }
        }
        .sheet(item: $coordinator.activeSheet) { sheet in
            sheetContent(sheet)
        }
        .sheet(isPresented: Binding(get: { quickConnect?.isPresented ?? false },
                                    set: { quickConnect?.isPresented = $0 })) {
            if let quickConnect {
                QuickConnectView(model: quickConnect, reachability: reachability.latestStatus(for:))
            }
        }
        .sheet(isPresented: $showsDiscovery, onDismiss: {
            if let draft = discoveredDraft {
                discoveredDraft = nil
                coordinator.newConnection(prefilled: draft)
            }
        }) {
            NearbyDevicesView(discovery: discovery, profiles: library.profiles) { discoveredDraft = $0.draftProfile() }
        }
        .sheet(item: $deviceDiagnostics) { request in
            switch request {
            case .connect(let profile, let selection):
                ConnectionDiagnosticsView(profile: profile, diagnosticSelection: selection,
                    speedTestStore: coordinator.metrics.store, speedTestContext: coordinator.speedTestContext) { result, routeID in
                        coordinator.applySpeedTestRecommendation(result, routeID: routeID, measuredProfile: profile)
                    }
            case .export(let profile, let snapshot):
                DeviceDiagnosticArchiveSheet(profile: profile, snapshot: snapshot, store: coordinator.metrics.store)
            }
        }
        .alert("连接配置", isPresented: storageAlertBinding) {
            Button("好") {}
        } message: {
            Text(library.storageMessage ?? "")
        }
        .confirmationDialog(
            pendingDeletions.count == 1 ? "删除“\(pendingDeletions[0].name)”？" : "删除 \(pendingDeletions.count) 台设备？",
            isPresented: deletionDialogBinding,
            titleVisibility: .visible
        ) {
            Button("删除", role: .destructive) {
                for profile in pendingDeletions where coordinator.status(of: profile.id) == nil {
                    selection.remove(profile.id)
                    fileBrowsers.forget(profile.id)
                    remoteHosts?.forget(profile.id)
                    remoteAppScans?.forget(profile.id)
                    macAppScans?.forget(profile.id)
                    macAppSessions?.forget(profile.id)
                    coordinator.deleteProfile(profile.id)
                }
                pendingDeletions = []
            }
            Button("取消", role: .cancel) { pendingDeletions = [] }
        } message: {
            let what = "连接配置、保存的密码、本机图像缓存、主机信息缓存和服务端画质设置的备份（之后不能再一键恢复）。"
            if pendingDeletions.count > 1 {
                Text("将删除：\(pendingDeletions.map(\.name).joined(separator: "、"))。\n同时删除它们的" + what)
            } else {
                Text("删除这条" + what)
            }
        }
    }

    // MARK: Detail

    @ViewBuilder
    private var detail: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.devices.title, count: "\(visibleProfiles.count) 台") {
                AddDeviceMenu(onManual: coordinator.newConnection,
                              onDiscover: { showsDiscovery = true },
                              onSSH: { coordinator.newConnection(prefilled: $0.draftProfile) },
                              onRDP: { libraryFiles?.chooseRDPFiles() })
                PageSearchField(text: $search, prompt: "搜索名称、地址或用户名", isFocused: $searchFocused)
            } filters: {
                FilterPills(items: SidebarSection.allCases.filter { $0 != .online || showsDeviceReachability },
                            selection: Binding(get: { currentSection }, set: { section = $0 }),
                            title: \.shortTitle,
                            count: { $0 == .online ? library.profiles.filter(isOnline).count : library.count(in: $0) })
            }
            if library.isReadOnly {
                ReadOnlyBanner()
            }
            if reachability.hasLocalNetworkDenial {
                LocalNetworkDeniedBanner()
            }
            if let quickConnect { UnsavedDeviceBanner(model: quickConnect) }
            ForEach(visibleProfiles.filter { coordinator.remoteAppNotices[$0.id] != nil }) { profile in
                if let program = coordinator.remoteAppNotices[profile.id] {
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(program.displayName) · \(profile.name)").font(.headline)
                            Text("已发送启动请求，暂未收到窗口。它可能只在菜单栏的托盘图标里。")
                        }
                        Spacer()
                        Button("打开桌面") { coordinator.openDesktopFromRemoteAppNotice(profile.id) }
                        Button("重试") { coordinator.openRemoteApp(program, on: profile.id) }
                        Button("关闭", systemImage: "xmark") { coordinator.remoteAppNotices[profile.id] = nil }
                            .labelStyle(.iconOnly).buttonStyle(.borderless)
                    }
                    .padding(10)
                }
            }
            if visibleProfiles.isEmpty {
                EmptyStateView(section: currentSection, search: search, onAdd: coordinator.newConnection,
                               nearby: library.profiles.isEmpty ? emptyListDiscovery : nil,
                               onAddNearby: { coordinator.newConnection(prefilled: $0.draftProfile()) },
                               onDiscover: { showsDiscovery = true },
                               onImportSSH: { coordinator.newConnection(prefilled: $0.draftProfile) },
                               onImportRDP: libraryFiles.map { files in { files.chooseRDPFiles() } })
            } else {
                DeviceCollectionView(
                    profiles: visibleProfiles,
                    layout: layout,
                    selection: $selection,
                    status: coordinator.status(of:),
                    activeRoute: coordinator.activeRoute(for:),
                    activeLaunchProfile: coordinator.activeLaunchProfile(for:),
                    reachability: reachability.latestStatus(for:),
                    transferSummary: fileBrowsers.transferSummary(for:),
                    progress: { id in library.profile(id: id).flatMap { coordinator.progress(for: $0) } },
                    connectedSince: coordinator.connectedSince,
                    liveRates: { LiveRates(snapshot: coordinator.metrics.snapshot(for: $0)) },
                    wakeNotice: { coordinator.manualWakeNotices[$0] },
                    actions: actions)
            }
        }
        // .rdp files dropped next to the devices.
        .dropDestination(for: URL.self) { urls, _ in
            libraryFiles?.importRDP(urls) ?? false
        }
    }

    /// The 设备 menu's target; nil while a sheet or dialog is up, so ⌘E cannot replace an open editor.
    private var commandTarget: DeviceCommandTarget? {
        guard coordinator.activeSheet == nil, quickConnect?.isPresented != true, !showsDiscovery,
              deviceDiagnostics == nil, pendingDeletions.isEmpty else { return nil }
        return DeviceCommandTarget(
            ids: visibleProfiles.map(\.id).filter(selection.contains),
            status: coordinator.status(of:),
            canBrowseFiles: { library.profile(id: $0)?.tunnel.isConfigured == true },
            actions: actions,
            focusSearch: { searchFocused = true })
    }

    private var actions: DeviceActions {
        DeviceActions(
            connect: { coordinator.connect($0) },
            edit: coordinator.edit,
            duplicate: { id in
                if let copy = library.duplicate(id: id) { selection = [copy.id] }
            },
            disconnect: coordinator.disconnect,
            delete: { id in presentAfterMenu { pendingDeletions = library.profile(id: id).map { [$0] } ?? [] } },
            browseFiles: { id in openWindow(id: AppDelegate.filesWindowID, value: id) },
            uploadFiles: { id, urls in
                fileBrowsers.model(for: id).uploadToRemoteDownloads(urls)
                openWindow(id: AppDelegate.filesWindowID, value: id)
            },
            wake: coordinator.wake,
            canWake: coordinator.canWake,
            performanceMonitor: { coordinator.openPerformanceMonitor?($0) },
            history: {
                openWindow(id: AppDelegate.performanceWindowID, value: PerformanceDestination.history(profileID: $0))
            },
            diagnose: { id in
                presentAfterMenu {
                    if let profile = library.profile(id: id) {
                        deviceDiagnostics = .connect(profile, selection: coordinator.diagnosticSelection(for: profile))
                    }
                }
            },
            exportDiagnostics: { id in
                presentAfterMenu {
                    if let profile = library.profile(id: id) {
                        deviceDiagnostics = .export(profile, snapshot: coordinator.metrics.snapshot(for: id))
                    }
                }
            },
            usesPowerQuality: coordinator.usesPowerQuality(for:),
            powerQualityReconnectNotice: coordinator.powerQualityReconnectNotice(for:),
            reconnectForPowerQuality: coordinator.reconnectForPowerQuality,
            remote: RemoteMenuActions.using(remoteHosts, library: library),
            exportRDP: { libraryFiles?.exportRDP($0) },
            remoteApps: { id in
                library.profile(id: id).flatMap { SessionCoordinator.offersRemoteApps($0) ? $0.remoteApps : nil }
            },
            openRemoteApp: { coordinator.openRemoteApp($1, on: $0) },
            openOrActivateRemoteApp: { coordinator.openOrActivateRemoteApp($1, on: $0) },
            runningRemoteAppIDs: { coordinator.runningRemoteAppIDs($1, on: $0) },
            removeRemoteApp: { coordinator.removeRemoteApp($1, from: $0) },
            manageRemoteApps: { coordinator.manageRemoteApps($0) },
            scanRemoteApps: { remoteAppScans?.show($0) },
            macApps: { id in
                library.profile(id: id).flatMap { MacAppSessions.offersMacApps($0) ? $0.macApps : nil }
            },
            openMacApp: { macAppSessions?.open($1, on: $0) },
            scanMacApps: { macAppScans?.show($0) },
            prewarmSSH: { coordinator.prewarmSSH(for: $0, hovered: $1) },
            connectMany: { DeviceBatch.connect($0, coordinator: coordinator) },
            wakeMany: { DeviceBatch.wake($0, coordinator: coordinator) },
            deleteMany: { ids in presentAfterMenu { pendingDeletions = ids.compactMap { library.profile(id: $0) } } },
            sshAlias: sshAlias,
            openTerminal: openTerminal,
            toggleInspector: { withAnimation(SoleilMotion.spring) { showsInspector.toggle() } })
    }

    @ViewBuilder
    private var inspector: some View {
        let chosen = visibleProfiles.filter { selection.contains($0.id) }
        if chosen.count == 1, let profile = chosen.first {
            DeviceInspector(profile: profile,
                            status: coordinator.status(of: profile.id),
                            activeRoute: coordinator.activeRoute(for: profile.id),
                            launch: coordinator.activeLaunchProfile(for: profile.id),
                            reachability: reachability.latestStatus(for: profile.id),
                            connectedSince: coordinator.connectedSince(profile.id),
                            actions: actions)
                .id(profile.id)
        } else {
            ContentUnavailableView(chosen.isEmpty ? "选择一台设备" : "已选择 \(chosen.count) 台设备",
                                   systemImage: "display")
        }
    }

    /// Sheets and dialogs asked for from a card's right-click menu were dropped: the item's action runs
    /// while the menu is still tracking. The default run-loop mode only resumes once the menu has closed
    /// (main-queue blocks would still run during tracking).
    private func presentAfterMenu(_ present: @escaping @MainActor () -> Void) {
        RunLoop.main.perform(inModes: [.default]) {
            MainActor.assumeIsolated { present() }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .automatic) {
            Picker("布局", selection: $layout) {
                Label("网格", systemImage: "square.grid.2x2").tag(DeviceLayout.grid)
                Label("列表", systemImage: "list.bullet").tag(DeviceLayout.list)
            }
            .pickerStyle(.segmented)
            .help("切换网格或列表")
        }
        if layout == .grid {
            ToolbarItem(placement: .automatic) {
                Menu {
                    Picker("排序", selection: $deviceSort) {
                        ForEach(DeviceSort.allCases, id: \.self) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.inline)
                } label: {
                    Label("排序", systemImage: "arrow.up.arrow.down")
                }
                .help("排序：\(deviceSort.title)")
            }
        }
        ToolbarItem(placement: .primaryAction) {
            Button {
                withAnimation(SoleilMotion.spring) { showsInspector.toggle() }
            } label: {
                Label("简介", systemImage: "sidebar.trailing")
            }
            .keyboardShortcut("i", modifiers: [.command, .option])
            .help("显示或隐藏简介（⌥⌘I）")
        }
    }

    // MARK: Sheets

    @ViewBuilder
    private func sheetContent(_ sheet: ActiveSheet) -> some View {
        switch sheet {
        case let .editor(profile, isNew):
            ConnectionEditorSheet(
                profile: profile,
                isNew: isNew,
                savedPasswordBinding: isNew ? nil : coordinator.savedPasswordBinding(for: profile.id),
                savedSSHPasswordBinding: isNew ? nil : coordinator.savedPasswordBinding(for: profile.id, kind: .ssh),
                speedTestStore: coordinator.metrics.store,
                speedTestContext: coordinator.speedTestContext,
                onForgetPassword: { coordinator.forgetPassword(for: profile.id, kind: $0) },
                onSave: { coordinator.saveEditor($0, isNew: isNew) },
                onCancel: coordinator.cancelSheet,
                startsOn: coordinator.editorShowsRemoteApps ? .remoteApps : .connection,
                onScanRemoteApps: { saved in
                    coordinator.saveEditor(saved, isNew: isNew)
                    remoteAppScans?.show(saved.id)
                })
        case let .password(request):
            PasswordPromptSheet(
                profile: request.selection?.actual ?? library.profile(id: request.profileID),
                request: request,
                onSubmit: { coordinator.submitPassword($0, remember: $1, for: request) },
                onCancel: coordinator.cancelSheet)
                .interactiveDismissDisabled(!request.mayRemember)
        case let .failure(failure):
            if failure.documentClosed {
                VStack(alignment: .leading, spacing: 12) {
                    Text(failure.error.title).font(.headline)
                    Text(failure.error.detail)
                    HStack {
                        Spacer()
                        Button("关闭", action: coordinator.cancelSheet).keyboardShortcut(.defaultAction)
                    }
                }
                .padding(20)
                .frame(width: 440)
            } else {
                ConnectionFailureDiagnosticsView(failure: failure, profile: library.profile(id: failure.profileID),
                                                 coordinator: coordinator)
                    .id(failure.id)
            }
        case let .sendText(profileID, sessionID):
            SessionTextSheet(onSend: { coordinator.submitRemoteText($0, for: profileID, sessionID: sessionID) },
                             onCancel: coordinator.cancelSheet)
        }
    }

    private var storageAlertBinding: Binding<Bool> {
        Binding(
            get: { library.storageMessage != nil },
            set: { if !$0 { library.storageMessage = nil } })
    }

    private var deletionDialogBinding: Binding<Bool> {
        Binding(
            get: { !pendingDeletions.isEmpty },
            set: { if !$0 { pendingDeletions = [] } })
    }
}

private struct ReadOnlyBanner: View {
    var body: some View {
        Label("连接配置来自更新版本的 Soleil，当前为只读模式，修改不会保存。", systemImage: "lock")
            .font(.callout)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, SoleilTheme.gridPadding)
            .padding(.vertical, 8)
            .background(SoleilTheme.warning.opacity(0.15))
    }
}

#if DEBUG
#Preview("设备列表") {
    let library = DeviceListViewModel(previewProfiles: PreviewData.profiles)
    return ContentView(library: library, coordinator: SessionCoordinator(library: library),
                       fileBrowsers: PreviewData.fileBrowsers(library), reachability: ReachabilityMonitor())
        .frame(width: 1000, height: 620)
}

#Preview("空列表") {
    let library = DeviceListViewModel(previewProfiles: [])
    return ContentView(library: library, coordinator: SessionCoordinator(library: library),
                       fileBrowsers: PreviewData.fileBrowsers(library), reachability: ReachabilityMonitor())
        .frame(width: 900, height: 560)
}
#endif
