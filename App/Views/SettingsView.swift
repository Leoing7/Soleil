import AppKit
import SoleilCore
import SwiftUI

struct SettingsView: View {
    let coordinator: SessionCoordinator
    var sshTool: SSHToolModel?
    var notebook: NotebookModel?
    @Environment(ConnectionSync.self) private var connectionSync: ConnectionSync?
    @Environment(LibraryFiles.self) private var libraryFiles: LibraryFiles?

    @AppStorage(AppSettingsKey.engineSource) private var engineSource: EngineSource = .bundled
    @AppStorage(AppSettingsKey.customEnginePath) private var customEnginePath = ""
    @AppStorage(RemoteAppDock.preferenceKey) private var showsRemoteAppDockIcons = true
    @State private var confirmsDockIconCleanup = false
    @AppStorage(RemoteAppTraySettings.key) private var showsRemoteAppTrayIcons = RemoteAppTraySettings.defaultEnabled
    @AppStorage(AppSettingsKey.showsDeviceReachability)
    private var showsDeviceReachability = AppSettings.defaultShowsDeviceReachability
    @AppStorage(AppSettingsKey.screenshotDestination) private var screenshotDestination: ScreenshotDestination = .clipboard
    @AppStorage(AppSettingsKey.metricsRetentionDays) private var metricsRetentionDays = AppSettings.defaultMetricsRetentionDays
    @AppStorage(AppSettingsKey.powerQualityEnabled)
    private var powerQualityEnabled = AppSettings.defaultPowerQualityEnabled
    @AppStorage(AppSettingsKey.powerQualityForLowPowerMode)
    private var powerQualityForLowPowerMode = AppSettings.defaultPowerQualityForLowPowerMode
    @AppStorage(AppSettingsKey.powerQualityOnBattery)
    private var powerQualityOnBattery = AppSettings.defaultPowerQualityOnBattery
    @AppStorage(AppSettingsKey.powerQualityForLowBattery)
    private var powerQualityForLowBattery = AppSettings.defaultPowerQualityForLowBattery
    @State private var bitmapCacheBytes: Int64?
    /// What the logs and performance records take now.
    @State private var logBytes: Int64?
    @State private var cacheMessage: String?
    private let bitmapCache = BitmapCache()

    private var resolved: Result<URL, EngineLocatorError> {
        AppSettings.engineLocator().resolve(source: engineSource, customPath: customEnginePath)
    }

    /// The settings in five panes chosen on the left. One fixed window size for all of them,
    /// so switching never makes the window jump; each pane scrolls.
    @AppStorage("settingsPane") private var selectedPane: SettingsPane = .general
    @AppStorage(AppSettingsKey.leanInterface) private var leanInterface = false

    var body: some View {
        HStack(spacing: 0) {
            List(SettingsPane.allCases, selection: Binding(get: { selectedPane }, set: { if let pane = $0 { selectedPane = pane } })) { pane in
                Label {
                    Text(pane.title)
                } icon: {
                    SettingsPaneIcon(pane: pane)
                }
                .tag(pane)
            }
            .listStyle(.sidebar)
            .frame(width: 184)
            Divider()
            VStack(alignment: .leading, spacing: 0) {
                Text(selectedPane.title)
                    .font(.system(size: 20, weight: .bold))
                    .padding(.horizontal, 24)
                    .padding(.top, 18)
                    .padding(.bottom, 2)
                Form { paneContent(selectedPane) }
                    .formStyle(.grouped)
                    .scrollContentBackground(.hidden)
            }
            .id(selectedPane)
            .modifier(PageEntrance())
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(SoleilTheme.canvasBackground)
        }
        .frame(width: 780, height: 580)
        .navigationTitle("设置")
        .onChange(of: coordinator.activeBitmapCacheIDs(), initial: true) { _, active in
            updateCacheSize()
            if active.isEmpty, cacheMessage == pendingCacheMessage { cacheMessage = nil }
        }
    }

    @ViewBuilder
    private func paneContent(_ pane: SettingsPane) -> some View {
        switch pane {
        case .general: generalTab
        case .connection: connectionTab
        case .security: securityTab
        case .diagnostics: diagnosticsTab
        case .engine: engineTab
        }
    }

    @ViewBuilder
    private var generalTab: some View {
        Section {
            Picker("主题色", selection: Binding(get: { AppAccent.shared.style },
                                               set: { AppAccent.shared.setStyle($0) })) {
                ForEach(AccentStyle.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            
            Toggle("精简界面", isOn: $leanInterface)
                .help("关闭玻璃效果和动画")
            Toggle("显示设备在线状态", isOn: $showsDeviceReachability)
            if BetaFeatures.remotePrograms {
                Toggle("远程程序在程序坞里分开显示", isOn: $showsRemoteAppDockIcons)
                    .onChange(of: showsRemoteAppDockIcons) { coordinator.remoteAppDock?.settingsChanged() }
                Button("清理程序坞图标…", role: .destructive) { confirmsDockIconCleanup = true }
                    .confirmationDialog("清理远程程序坞图标？", isPresented: $confirmsDockIconCleanup,
                                        titleVisibility: .visible) {
                        Button("清理", role: .destructive) { coordinator.remoteAppDock?.clearInstalledIcons() }
                    } message: {
                        Text("清理后可能需要重新固定程序坞上的远程程序。")
                    }
            }
            Picker("会话截图保存到", selection: $screenshotDestination) {
                ForEach(ScreenshotDestination.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            AppLifecycleSettingsRows()
        }
        NotificationSettingsSection()
        MenuBarSettingsSection()
        LinkSettingsSection()
        if let connectionSync, let libraryFiles {
            LibrarySettingsSection(sync: connectionSync, files: libraryFiles)
        }
        SleepSettingsSection()
        TerminalSettingsSection()
    }

    @ViewBuilder
    private var connectionTab: some View {
        NewDeviceDefaultsSection()
        if BetaFeatures.remotePrograms {
            Section("远程程序") {
                Toggle("在菜单栏显示远程程序的托盘图标", isOn: $showsRemoteAppTrayIcons)
            }
        }
        powerQualitySettings
        AWDLLowLatencySection()
        SSHTunnelWarmSettings()
        SystemShortcutPermissionSection(engineSource: engineSource)
    }

    @ViewBuilder
    private var securityTab: some View {
        PasswordUnlockSettingsSection()
        SavedPasswordsSettingsSection(profiles: { coordinator.libraryProfiles },
                                      sshHosts: {
                                          guard let sshTool, sshTool.loadError == nil else { return nil }
                                          sshTool.reload()
                                          return sshTool.loadError == nil ? Set(sshTool.records.map(\.alias)) : nil
                                      },
                                      notes: {
                                          Dictionary((notebook?.items ?? []).map { ($0.id, $0.title) },
                                                     uniquingKeysWith: { first, _ in first })
                                      })
        AIShareSettingsSection()
        RememberedAgentsSection()
    }

    @ViewBuilder
    private var diagnosticsTab: some View {
        Section {
            Stepper("性能记录保留 \(metricsRetentionDays) 天", value: $metricsRetentionDays)
                .help("最多保留 500 MB 的性能记录")
                .onChange(of: metricsRetentionDays) { _, days in
                    if days < 1 { metricsRetentionDays = 1 }
                }
            LabeledContent("当前占用") {
                Text(logBytes.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) } ?? "正在计算…")
                    .monospacedDigit()
            }
            LabeledContent("记录文件夹") {
                Button("在 Finder 中显示") {
                    let directory = SessionLogs.directory
                    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                    NSWorkspace.shared.open(directory)
                }
                .help("最多保留 50 个连接日志")
            }
        } header: {
            Text("日志与性能记录")
        }
        .task { logBytes = await Self.folderSize(SessionLogs.directory) }
        Section("图像缓存") {
            LabeledContent("当前占用") {
                Text(bitmapCacheBytes.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) }
                     ?? "无法读取")
            }
            Button("清除图像缓存", action: clearBitmapCache)
                .disabled(bitmapCacheBytes == 0)
            if let cacheMessage {
                Text(cacheMessage).font(.caption).foregroundStyle(SoleilTheme.secondaryText)
            }
        }
    }

    @ViewBuilder
    private var engineTab: some View {
        Section {
            Picker("会话引擎", selection: $engineSource) {
                ForEach(EngineSource.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .help("部分连接与显示功能需要内置引擎")
            if engineSource == .custom {
                HStack {
                    TextField("路径", text: $customEnginePath, prompt: Text("/path/to/sdl3-freerdp"))
                        .font(SoleilTheme.monospaced)
                    Button("选择…", action: chooseCustomEngine)
                }
            }
            engineStatus
        }
    }

    /// The bytes of the regular files in a folder and below it.
    private static func folderSize(_ url: URL) async -> Int64 {
        await Task.detached(priority: .utility) { walkSize(url) }.value
    }

    nonisolated private static func walkSize(_ url: URL) -> Int64 {
        let keys: [URLResourceKey] = [.isRegularFileKey, .totalFileAllocatedSizeKey, .fileSizeKey]
        guard let walker = FileManager.default.enumerator(at: url, includingPropertiesForKeys: keys) else { return 0 }
        var total: Int64 = 0
        while let file = walker.nextObject() as? URL {
            guard let values = try? file.resourceValues(forKeys: Set(keys)), values.isRegularFile == true else { continue }
            total += Int64(values.totalFileAllocatedSize ?? values.fileSize ?? 0)
        }
        return total
    }

    private var powerQualitySettings: some View {
        Section {
            Toggle("省电时使用省电画质", isOn: $powerQualityEnabled)
                .help("符合任一条件时使用省电画质")
                .onChange(of: powerQualityEnabled) { _, enabled in
                    if enabled, powerQualityConditionCount == 0 { powerQualityForLowPowerMode = true }
                }
            if powerQualityEnabled {
                Toggle("低电量模式已开启", isOn: $powerQualityForLowPowerMode)
                    .disabled(powerQualityForLowPowerMode && powerQualityConditionCount == 1)
                Toggle("使用电池供电", isOn: $powerQualityOnBattery)
                    .disabled(powerQualityOnBattery && powerQualityConditionCount == 1)
                Toggle("电量低于 20%", isOn: $powerQualityForLowBattery)
                    .disabled(powerQualityForLowBattery && powerQualityConditionCount == 1)
            }
        } header: {
            Text("连接")
        }
    }

    private var powerQualityConditionCount: Int {
        [powerQualityForLowPowerMode, powerQualityOnBattery, powerQualityForLowBattery].filter { $0 }.count
    }

    private func updateCacheSize() {
        bitmapCacheBytes = try? bitmapCache.size()
    }

    private var pendingCacheMessage: String { "使用中的缓存会在会话结束时清除。" }

    private func clearBitmapCache() {
        do {
            cacheMessage = try coordinator.clearBitmapCaches() ? pendingCacheMessage : nil
        } catch {
            cacheMessage = "清除图像缓存失败。"
        }
        updateCacheSize()
    }

    @ViewBuilder
    private var engineStatus: some View {
        switch resolved {
        case .success(let url):
            Label(url.path, systemImage: "checkmark.circle")
                .font(SoleilTheme.monospaced)
                .foregroundStyle(.green)
                .lineLimit(2)
                .truncationMode(.middle)
                .textSelection(.enabled)
        case .failure(let error):
            Label(error.errorDescription ?? "\(error)", systemImage: "xmark.circle")
                .font(.caption)
                .foregroundStyle(SoleilTheme.danger)
        }
    }

    private func chooseCustomEngine() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.treatsFilePackagesAsDirectories = true
        panel.message = "选择 FreeRDP SDL3 客户端可执行文件"
        if panel.runModal() == .OK, let url = panel.url {
            customEnginePath = url.path
        }
    }
}

enum SettingsPane: String, CaseIterable, Identifiable {
    case general, connection, security, diagnostics, engine

    var id: Self { self }

    var title: String {
        switch self {
        case .general: "通用"
        case .connection: "连接"
        case .security: "安全"
        case .diagnostics: "诊断"
        case .engine: "引擎"
        }
    }

    var symbol: String {
        switch self {
        case .general: "gearshape.fill"
        case .connection: "network"
        case .security: "lock.shield.fill"
        case .diagnostics: "stethoscope"
        case .engine: "cpu.fill"
        }
    }

    @MainActor var color: Color {
        switch self {
        case .general: Color(nsColor: .systemGray)
        case .connection: SoleilTheme.accent
        case .security: AvatarColor.emerald.color
        case .diagnostics: AvatarColor.amber.color
        case .engine: AvatarColor.indigo.color
        }
    }
}

/// A pane's symbol in white on its colour, like System Settings.
private struct SettingsPaneIcon: View {
    let pane: SettingsPane

    var body: some View {
        RoundedRectangle(cornerRadius: 5, style: .continuous)
            .fill(pane.color.gradient)
            .frame(width: 20, height: 20)
            .overlay {
                Image(systemName: pane.symbol)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white)
            }
    }
}

#if DEBUG
#Preview {
    SettingsView(coordinator: SessionCoordinator(library: DeviceListViewModel(previewProfiles: [])))
}
#endif
