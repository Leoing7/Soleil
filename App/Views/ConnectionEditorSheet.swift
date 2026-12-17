import AppKit
import SoleilCore
import SwiftUI

struct ConnectionEditorSheet: View {
    let isNew: Bool
    let onForgetPassword: (SecretKind) -> Void
    let onSave: (ConnectionProfile) -> Void
    let onCancel: () -> Void
    /// Saves the draft, closes the editor and opens "扫描 Windows 上的程序".
    let onScanRemoteApps: ((ConnectionProfile) -> Void)?
    let speedTestStore: MetricsStore
    let speedTestContext: (ConnectionProfile, Route?) -> SpeedTestContext

    @State private var draft: ConnectionProfile
    @State private var customPreview: NSImage?
    @State private var pendingIcon: SessionDockIconStore.Artwork?
    @State private var iconError: String?
    @State private var iconImport: Task<Void, Never>?
    private let originalDockIcon: SessionDockIcon
    private let iconStore = SessionDockIconStore()
    /// The page shown, from the sidebar.
    @State private var section: EditorSection = .connection
    /// The fold-outs the user opened (they start closed).
    @State private var openFolds: Set<EditorFold> = []
    @State private var copied = false
    @State private var diagnosesDraft = false
    /// The 测试连接 shown above the footer.
    @State private var testRun: EditorTestRun?
    @AppStorage(AppSettingsKey.editorWidth) private var savedWidth = Double(SoleilTheme.editorIdealSize.width)
    @AppStorage(AppSettingsKey.editorHeight) private var savedHeight = Double(SoleilTheme.editorIdealSize.height)
    /// Off while the sheet opens, so its first layout does not overwrite the saved size.
    @State private var tracksSize = false
    /// `user@host:port` of the password saved in the Keychain, if any.
    @State private var savedPasswordBinding: String?
    /// The same for the SSH tunnel's password.
    @State private var savedSSHPasswordBinding: String?
    /// Hosts from the OpenSSH configuration.
    @State private var sshSuggestions: [SSHHostSuggestion]?
    @AppStorage(AppSettingsKey.engineSource) private var engineSource: EngineSource = .bundled

    init(profile: ConnectionProfile, isNew: Bool,
         savedPasswordBinding: String? = nil, savedSSHPasswordBinding: String? = nil,
         speedTestStore: MetricsStore = MetricsStore(),
         speedTestContext: @escaping (ConnectionProfile, Route?) -> SpeedTestContext = { _, _ in SpeedTestContext() },
         onForgetPassword: @escaping (SecretKind) -> Void = { _ in },
         onSave: @escaping (ConnectionProfile) -> Void, onCancel: @escaping () -> Void,
         startsOn: EditorSection = .connection, onScanRemoteApps: ((ConnectionProfile) -> Void)? = nil) {
        self.isNew = isNew
        self.onScanRemoteApps = onScanRemoteApps
        self.onForgetPassword = onForgetPassword
        self.onSave = onSave
        self.onCancel = onCancel
        self.speedTestStore = speedTestStore
        self.speedTestContext = speedTestContext
        _draft = State(initialValue: profile)
        originalDockIcon = profile.dockIcon
        _section = State(initialValue: startsOn)
        _savedPasswordBinding = State(initialValue: savedPasswordBinding)
        _savedSSHPasswordBinding = State(initialValue: savedSSHPasswordBinding)
    }

    private var issues: [ValidationIssue] { draft.validationIssues() }
    private var fieldIssues: EditorIssues { EditorIssues(all: issues, isNew: isNew) }
    private var changedSections: Set<EditorSection> {
        var reference = ConnectionProfile()
        reference.experience.keyboardMode = NewDeviceDefaults.selectedKeyboardMode()
        return EditorSection.changed(draft, from: reference)
    }

    var body: some View {
        // Not TabView: inside a sheet on macOS 26+ it truncated every tab title to "…".
        // Pages down the left, each with an error or a change dot.
        VStack(spacing: 0) {
            EditorPathPreview(profile: normalized(draft))
                .padding(.horizontal, 20)
                .padding(.vertical, 10)
            Divider()
            HStack(spacing: 0) {
                EditorSidebar(selection: $section, errors: fieldIssues.sectionsWithErrors,
                              changed: changedSections)
                    .frame(width: 172)
                Divider()
                page
                    .id(section)
                    .transition(.opacity)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .animation(.easeOut(duration: 0.12), value: section)
            }

            if let testRun {
                Divider()
                EditorConnectionTest(run: testRun, isStale: testRun.draft != normalized(draft),
                                     onRerun: startTest, onClose: { self.testRun = nil })
                    .id(testRun.id)
            }
            Divider()
            footer
        }
        // Resizable; the last size is kept.
        .frame(minWidth: SoleilTheme.editorMinSize.width, idealWidth: savedWidth, maxWidth: .infinity,
               minHeight: SoleilTheme.editorMinSize.height, idealHeight: savedHeight, maxHeight: .infinity)
        .background(ResizableSheetWindow(initialSize: CGSize(width: savedWidth, height: savedHeight)))
        .onAppear {
            if case .custom = draft.dockIcon, customPreview == nil {
                customPreview = iconStore.load(for: draft)?.image
            }
        }
        .onDisappear { iconImport?.cancel() }
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
            guard tracksSize else { return }
            savedWidth = size.width.rounded()
            savedHeight = size.height.rounded()
        }
        .task {
            try? await Task.sleep(for: .milliseconds(600))
            tracksSize = true
        }
        // The new-device default turns auto-wake on once a valid MAC is filled in.
        .onChange(of: draft.wake.macAddress != nil) { _, valid in
            if isNew, valid, NewDeviceDefaults.wakesWhenMACIsSet() { draft.wake.wakeBeforeConnect = true }
        }
        .sheet(isPresented: $diagnosesDraft) {
            let snapshot = normalized(draft)
            ConnectionDiagnosticsView(profile: snapshot, diagnosticSelection: SessionRouteSelection.preview(for: snapshot),
                                      speedTestStore: speedTestStore,
                                      speedTestContext: speedTestContext) { recommendation, routeID in
                recommendation.apply(to: &draft, routeID: routeID)
            }
        }
    }

    // MARK: Pages

    @ViewBuilder
    private var page: some View {
        switch section {
        case .connection: connectionPage
        case .display: displayPage
        case .input: inputPage
        case .remoteApps: remoteAppsPage
        case .devices: devicesPage
        case .sshOps: sshOpsPage
        case .securityNetwork: securityNetworkPage
        case .diagnostics: diagnosticsPage
        }
    }

    /// A fold-out's state; it is open while it holds a problem.
    private func foldState(_ fold: EditorFold) -> FoldState {
        FoldState(isExpanded: Binding(get: { openFolds.contains(fold) },
                                      set: { open in
                                          if open { openFolds.insert(fold) } else { openFolds.remove(fold) }
                                      }),
                  hasIssue: fieldIssues.has(fold))
    }

    private var connectionPage: some View {
        Form {
            Section {
                TextField("显示名称", text: $draft.name, prompt: Text("例如：书房台式机"))
                FieldIssue(issues: fieldIssues.name)
                TextField("用户名", text: $draft.username, prompt: Text("用户名、DOMAIN\\用户 或 user@domain"))
                FieldIssue(issues: fieldIssues.username)
                savedPasswordRow
            }
            RouteEditorSection(profile: $draft, isNew: isNew)
            Section("列表头像") {
                DeviceIconGrid(draft: $draft)
                LabeledContent("颜色") {
                    AvatarColorPicker(selection: $draft.avatarColor, automatic: .automatic(forDevice: draft))
                }
                RemoteIconSuggestionRow(profile: $draft)
            }
            Section("程序坞图标") {
                SessionDockIconSection(
                    hostName: SessionAppBundles.displayName(for: draft),
                    automaticImage: SessionDockIconCatalog.monogramImage(for: draft, pixelSize: 128)
                        ?? SessionDockIconCatalog.defaultSessionImage(),
                    selection: dockSelection,
                    customImage: customPreview, customError: iconError, onPickCustomFile: pickIcon,
                    onClearCustom: {
                        if case .custom = draft.dockIcon { draft.dockIcon = .automatic }
                        customPreview = nil
                        pendingIcon = nil
                        iconError = nil
                    })
                    .disabled(iconImport != nil)
            }
            WakeSection(options: $draft.wake, host: previewRouteProfile.host, port: previewRouteProfile.port,
                        macIssues: fieldIssues.mac, advancedIssues: fieldIssues.wakeAdvanced,
                        fold: foldState(.wake))
            ReconnectSection(options: $draft.reconnect, fold: foldState(.reconnect))
        }
        .formStyle(.grouped)
    }

    private var sshOpsPage: some View {
        Form {
            Section {
                LabeledContent("SSH 服务器") {
                    HStack(spacing: 8) {
                        TextField("SSH 服务器", text: $draft.tunnel.host,
                                  prompt: Text("地址或 SSH 主机名"))
                            .labelsHidden()
                        sshImportMenu
                    }
                }
                FieldIssue(issues: fieldIssues.sshHost)
                TextField("端口", value: $draft.tunnel.port, format: .number.grouping(.never), prompt: Text("22"))
                FieldIssue(issues: fieldIssues.sshPort)
                TextField("用户名", text: $draft.tunnel.username, prompt: Text("使用 SSH 配置或当前用户名"))
                FieldIssue(issues: fieldIssues.sshUsername)
                TextField("跳板机", text: $draft.tunnel.jumpHosts, prompt: Text("可选，例如 me@bastion:2222"))
                    .help("多个跳板机用逗号分隔，使用密钥或 SSH 代理登录")
                FieldIssue(issues: fieldIssues.jumpHosts)
            } header: {
                Text("服务器")
            }
            Section {
                Picker("认证方式", selection: $draft.tunnel.authentication) {
                    ForEach(SSHTunnelOptions.Authentication.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .help(sshAuthHelp)
                if draft.tunnel.authentication == .key {
                    LabeledContent("私钥") {
                        HStack(spacing: 8) {
                            Text(draft.tunnel.identityFile.isEmpty
                                 ? "未选择" : NSString(string: draft.tunnel.identityFile).abbreviatingWithTildeInPath)
                                .foregroundStyle(draft.tunnel.identityFile.isEmpty ? SoleilTheme.secondaryText : .primary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .help(draft.tunnel.identityFile)
                            Button("选择…", action: chooseIdentityFile)
                        }
                    }
                }
                SSHKeySetupButton(draft: $draft, isNew: isNew, forgetSavedPassword: savedSSHPasswordBinding == nil ? nil : {
                    onForgetPassword(.ssh)
                    savedSSHPasswordBinding = nil
                })
                savedSSHPasswordRow
            } header: {
                Text("登录")
            }
            Section {
                if draft.routes.isEmpty {
                    Toggle("通过 SSH 隧道连接远程桌面", isOn: $draft.tunnel.enabled)
                                        } else {
                    LabeledContent("隧道", value: "按路线设置")
                }
            } header: {
                Text("隧道")
            }
            FoldedSection("性能诊断", summary: draft.diagnostics.collectRemoteLoad ? "采集远程主机负载" : "关",
                          fold: foldState(.remoteLoad)) {
                Toggle("采集远程主机负载", isOn: $draft.diagnostics.collectRemoteLoad)
                    .help("macOS 和 Linux")
                if draft.diagnostics.collectRemoteLoad {
                    TextField("远程桌面服务进程", text: $draft.diagnostics.remoteProcessName,
                              prompt: Text("自动（ProRDP 或 xrdp）"))
                }
                FieldIssue(issues: fieldIssues.remoteProcessName)
            }
            RemoteManagementSection(profile: $draft, issues: fieldIssues.remoteSetting,
                                    fold: foldState(.remoteManagement))
            HostIdentitySection(profile: normalized(draft))
        }
        .formStyle(.grouped)
        .task {
            if sshSuggestions == nil { sshSuggestions = SSHHostImport().suggestions() }
        }
    }

    private var sshImportMenu: some View {
        Menu {
            SSHHostImportMenuItems(suggestions: sshSuggestions ?? []) { item in
                let tunnelOn = draft.tunnel.enabled
                draft.tunnel = item.options
                draft.tunnel.enabled = tunnelOn
            }
        } label: {
            Label("导入", systemImage: "square.and.arrow.down")
        }
        .fixedSize()
        .help("从 SSH 配置导入主机")
    }

    @ViewBuilder
    private var savedSSHPasswordRow: some View {
        if draft.tunnel.authentication == .password, let saved = savedSSHPasswordBinding {
            LabeledContent("SSH 密码") {
                Text(saved == SavedPasswords.binding(for: normalized(draft), kind: .ssh) ? "已保存" : "需要重新输入")
                    .foregroundStyle(SoleilTheme.secondaryText)
                Button("删除") {
                    onForgetPassword(.ssh)
                    savedSSHPasswordBinding = nil
                }
                .help("删除已保存的 SSH 密码")
            }
        }
    }

    private var sshAuthHelp: String {
        switch draft.tunnel.authentication {
        case .automatic: "使用 SSH 配置中的密钥或 SSH 代理"
        case .key: "选择没有口令的私钥，或使用已加入 SSH 代理的密钥"
        case .password: "连接时输入密码，也可保存到钥匙串"
        }
    }

    private func chooseIdentityFile() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        panel.directoryURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh")
        panel.prompt = "选择"
        panel.message = "选择 SSH 私钥（不是 .pub 公钥）"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        draft.tunnel.identityFile = url.path
    }

    /// Connected screens, plus the chosen one when it is not connected.
    private var screenChoices: [(id: String, title: String)] {
        var choices = NSScreen.screens.compactMap { screen in
            screen.displayKey.map { (id: $0, title: screen.localizedName) }
        }
        if let chosen = draft.display.preferredScreen, !choices.contains(where: { $0.id == chosen.id }) {
            choices.append((chosen.id, chosen.name + "（未连接）"))
        }
        return choices
    }

    private var preferredScreenBinding: Binding<String?> {
        Binding(
            get: { draft.display.preferredScreen?.id },
            set: { id in
                guard let id else { return draft.display.preferredScreen = nil }
                if id == draft.display.preferredScreen?.id { return }
                let name = NSScreen.screens.first { $0.displayKey == id }?.localizedName ?? "屏幕"
                draft.display.preferredScreen = .init(id: id, name: name)
            })
    }

    private var displayPage: some View {
        Form {
            Section("窗口") {
                Picker("窗口模式", selection: $draft.display.windowMode) {
                    ForEach(DisplayOptions.WindowMode.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                Picker("全屏范围", selection: $draft.display.fullscreenArea) {
                    ForEach(DisplayOptions.FullscreenArea.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                Picker(selection: preferredScreenBinding) {
                    Text("当前屏幕").tag(String?.none)
                    ForEach(screenChoices, id: \.id) { Text($0.title).tag(String?.some($0.id)) }
                } label: {
                    Text("显示器")
                }
                Picker("分辨率", selection: $draft.resolution.mode) {
                    Text("跟随屏幕").tag(ResolutionOption.Mode.matchScreen)
                    Text("固定尺寸").tag(ResolutionOption.Mode.fixed)
                }
                .disabled(draft.display.windowMode == .fullscreen)
                if draft.display.windowMode == .windowed && draft.resolution.mode == .fixed {
                    Picker("预设", selection: presetBinding) {
                        Text("自定义").tag(ResolutionPreset?.none)
                        ForEach(ResolutionOption.presets) { Text($0.title).tag(ResolutionPreset?.some($0)) }
                    }
                    HStack {
                        TextField("宽", value: $draft.resolution.width, format: .number.grouping(.never))
                        Text("×").foregroundStyle(SoleilTheme.secondaryText)
                        TextField("高", value: $draft.resolution.height, format: .number.grouping(.never))
                    }
                    .help(draft.display.pixelDensity == .retina ? "尺寸以像素计" : "尺寸以点计")
                }
                Picker("清晰度", selection: $draft.display.pixelDensity) {
                    ForEach(DisplayOptions.PixelDensity.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                .help(draft.display.pixelDensity.note)
                Toggle("动态分辨率", isOn: dynamicResolutionBinding)
                    .disabled(draft.display.pixelDensity == .standard)
            }
            Section("画质") {
                Picker("编码", selection: $draft.display.codec) {
                    ForEach(DisplayOptions.Codec.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .help(draft.display.codec.note ?? "")
                Picker("桌面缩放", selection: $draft.display.desktopScalePercent) {
                    Text("自动").tag(Int?.none)
                    ForEach(scaleChoices, id: \.self) { Text("\($0)%").tag(Int?.some($0)) }
                }
            }
            ConnectionQualitySection(profile: $draft, store: speedTestStore, context: speedTestContext)
        }
        .formStyle(.grouped)
    }

    /// Why files cannot be copied with the current choices; nil when they can.
    private var filePasteNote: String? {
        let devices = draft.devices
        if devices.clipboard == .off { return "剪贴板已关闭" }
        if draft.usesSSHClipboard { return "SSH 通道只同步文字" }
        if devices.filePaste != .followClipboard && devices.effectiveFilePaste == .off
            && devices.filePaste != .off {
            return "剪贴板不允许这个方向"
        }
        return nil
    }

    private var devicesPage: some View {
        Form {
            Section("剪贴板与声音") {
                Picker("剪贴板", selection: $draft.devices.clipboard) {
                    ForEach(DeviceOptions.ClipboardMode.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                if draft.offersSSHClipboard || draft.devices.clipboardTransport == .ssh {
                    Picker("剪贴板通道", selection: $draft.devices.clipboardTransport) {
                        ForEach(DeviceOptions.ClipboardTransport.allCases, id: \.self) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .disabled(draft.devices.clipboard == .off)
                }
                Picker(selection: $draft.devices.filePaste) {
                    ForEach(DeviceOptions.FilePasteMode.choices(for: draft.devices.clipboard,
                                                                current: draft.devices.filePaste),
                            id: \.self) { Text($0.title).tag($0) }
                } label: {
                    Text("复制粘贴文件")
                    if let filePasteNote {
                        Text(filePasteNote).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(draft.devices.clipboard == .off || draft.usesSSHClipboard)
                Picker("播放声音", selection: $draft.devices.sound) {
                    ForEach(DeviceOptions.SoundPlayback.allCases, id: \.self) { Text($0.title).tag($0) }
                }
            }
            Section {
                Toggle("麦克风", isOn: $draft.devices.microphone)
                Toggle("摄像头", isOn: $draft.devices.camera)
                Toggle("打印机", isOn: $draft.devices.printers)
                    .help("共享这台 Mac 上的全部打印机")
                Toggle("智能卡", isOn: $draft.devices.smartcards)
            } header: {
                Text("在远程会话中使用")
            }
            Section {
                Toggle("共享文件夹", isOn: $draft.devices.shareFolders)
                    .help("在远程电脑的“此电脑”中打开共享文件夹")
                ForEach($draft.devices.folders) { $folder in
                    sharedFolderRow($folder)
                }
                .disabled(!draft.devices.shareFolders)
                HStack {
                    Spacer()
                    Button("添加文件夹…", action: addSharedFolders)
                }
                if engineSource != .bundled && draft.devices.folders.contains(where: \.readOnly) {
                    Label("只读共享需要内置引擎", systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.warning)
                }
            } header: {
                Text("文件夹")
            }
            Section {
                Toggle("共享 Soleil 中转文件夹", isOn: $draft.devices.transferFolder)
                    .help("在远程电脑的“此电脑”中打开 Soleil")
                if draft.devices.transferFolder {
                    LabeledContent("本机位置") {
                        HStack(spacing: 8) {
                            Text((TransferFolder.url(for: draft).path as NSString).abbreviatingWithTildeInPath)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .foregroundStyle(SoleilTheme.secondaryText)
                            Button("在 Finder 中显示") {
                                if let url = try? TransferFolder.prepare(for: draft) {
                                    NSWorkspace.shared.activateFileViewerSelecting([url])
                                }
                            }
                            .controlSize(.small)
                        }
                    }
                }
            } header: {
                Text("中转文件夹")
            }
            Section("拖入会话的文件") {
                Picker("保存位置", selection: $draft.sessionDropDestination) {
                    ForEach(SessionDropDestination.allCases, id: \.self) { Text($0.title).tag($0) }
                }
            }
            TransferPrioritySection(priority: $draft.transferPriority, rate: $draft.transferRateLimit)
        }
        .formStyle(.grouped)
    }

    private func sharedFolderRow(_ folder: Binding<SharedFolder>) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "folder")
                .foregroundStyle(SoleilTheme.iconForeground)
            VStack(alignment: .leading, spacing: 2) {
                TextField("名称", text: folder.name, prompt: Text("共享名称"))
                    .labelsHidden()
                    .textFieldStyle(.plain)
                // A folder from another Mac (iCloud sync) that is missing here stays, marked.
                let isMissing = !FileManager.default.fileExists(atPath: folder.wrappedValue.path)
                Text(isMissing ? "这台 Mac 上没有：\(folder.wrappedValue.path)" : folder.wrappedValue.path)
                    .font(.caption)
                    .foregroundStyle(isMissing ? SoleilTheme.warning : SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(isMissing ? "这台 Mac 上没有这个文件夹" : folder.wrappedValue.path)
            }
            Spacer()
            Toggle("只读", isOn: folder.readOnly)
                .toggleStyle(.checkbox)
            Button {
                draft.devices.folders.removeAll { $0.id == folder.wrappedValue.id }
            } label: {
                Image(systemName: "minus.circle")
            }
            .buttonStyle(.borderless)
            .help("不再共享这个文件夹")
            .accessibilityLabel("不再共享这个文件夹")
        }
    }

    private func addSharedFolders() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = true
        panel.prompt = "共享"
        panel.message = "选择要在远程会话中访问的文件夹"
        guard panel.runModal() == .OK else { return }
        for url in panel.urls {
            let folder = SharedFolder.suggested(for: url.path, existing: draft.devices.folders)
            draft.devices.folders.append(folder)
        }
        draft.devices.shareFolders = true
    }

    private var inputPage: some View {
        Form {
            Section("键盘与滚动") {
                KeyboardModePicker(selection: $draft.experience.keyboardMode, usesBundledEngine: engineSource == .bundled)
                Toggle("文字模式使用英文键盘布局",
                       isOn: $draft.experience.useUSKeyboardInTextMode)
                    .disabled(engineSource != .bundled || draft.experience.keyboardMode != .text)
                    .help("Windows 使用英文键盘布局")
                if draft.remoteSystem == .macOS {
                    LabeledContent("Mac 快捷键") {
                        Text("按原位置发送")
                            .foregroundStyle(.secondary)
                    }
                    .help("⌘、⌥ 和组合键原样发送")
                } else {
                    Picker("Mac 快捷键", selection: $draft.experience.macShortcutChoice) {
                        ForEach(ExperienceOptions.MacShortcutChoice.allCases, id: \.self) { Text($0.title).tag($0) }
                    }
                    .disabled(engineSource != .bundled)
                    .help("⌘C、⌘V、⌘X、⌘A、⌘Z、⌘F 发送为 Ctrl 组合键，⌘⇧Z 发送为 Ctrl+Y")
                }
                Toggle("双指捏合缩放远端应用", isOn: $draft.experience.pinchZoom)
                    .disabled(engineSource != .bundled)
                Picker("滚动方向", selection: $draft.experience.scrollDirection) {
                    ForEach(ExperienceOptions.ScrollDirection.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                .help(draft.experience.scrollDirection.note)
                ScrollSpeedControl(speed: $draft.experience.scrollSpeed, bundled: engineSource == .bundled)
                if engineSource != .bundled {
                    Label("滚动设置需要内置引擎", systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.warning)
                }
            }
            SystemShortcutSection(options: $draft.experience.systemShortcuts, deviceIconID: draft.iconID,
                                  engineSource: engineSource, sound: draft.devices.sound)
        }
        .formStyle(.grouped)
    }

    private var remoteAppsPage: some View {
        Form {
            RemoteAppsEditorSection(profile: $draft, canScan: issues.isEmpty && iconImport == nil,
                                    scan: onScanRemoteApps.map { action in { save(using: action) } })
        }
        .formStyle(.grouped)
    }

    private var securityNetworkPage: some View {
        Form {
            Section("证书") {
                Picker("证书策略", selection: $draft.security.certificatePolicy) {
                    ForEach(CertificatePolicy.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .help(draft.security.certificatePolicy.note)
                if draft.security.certificatePolicy == .ignore {
                    Label("证书验证已关闭", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(SoleilTheme.warning)
                }
            }
            Section("网络") {
                Picker("网络类型", selection: $draft.experience.network) {
                    ForEach(ExperienceOptions.NetworkType.allCases, id: \.self) { Text($0.title).tag($0) }
                }
            }
            NetworkTuningSection(profile: $draft, bundled: engineSource == .bundled, fold: foldState(.networkTuning))
            Section("Agent") {
                Picker("连接后", selection: $draft.security.agentAutoShare) {
                    ForEach(AgentAutoShare.allCases, id: \.self) { Text($0.title).tag($0) }
                }
            }
        }
        .formStyle(.grouped)
    }

    private var diagnosticsPage: some View {
        Form {
            Section("诊断") {
                Toggle("下次连接使用排查模式", isOn: $draft.diagnostics.troubleshootNextConnection)
                Button("诊断连接…") { diagnosesDraft = true }
            }
            Section {
                TextField("附加参数", text: $draft.extraArguments, prompt: Text("例如：/kbd:layout:0x409 +auto-reconnect"),
                          axis: .vertical)
                    .font(SoleilTheme.monospaced)
                    .lineLimit(2...4)
                    .help("请勿在参数中填写密码")
                FieldIssue(issues: fieldIssues.extraArguments)
            } header: {
                Text("附加 FreeRDP 参数")
            }
            Section {
                ScrollView {
                    Text(previewCommand)
                        .font(SoleilTheme.monospaced)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(minHeight: 90, maxHeight: 140)
                HStack {
                    Spacer()
                    Button(copied ? "已拷贝" : "拷贝命令") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(previewCommand, forType: .string)
                        copied = true
                    }
                }
            } header: {
                Text("等效命令（密码已隐藏）")
            }
        }
        .formStyle(.grouped)
        .onChange(of: draft) { copied = false }
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 12) {
            Button("测试连接", action: startTest)
                .disabled(!issues.isEmpty)
                .help(issues.isEmpty ? "检查网络、端口、SSH 和远程桌面" : "有需要修改的项")
            if let issue = issues.first {
                Label(issue.message, systemImage: "exclamationmark.circle")
                    .font(.callout)
                    .foregroundStyle(SoleilTheme.danger)
                    .lineLimit(2)
            }
            Spacer()
            Button("取消", role: .cancel, action: onCancel)
                .keyboardShortcut(.cancelAction)
            Button(isNew ? "添加" : "保存") { save(using: onSave) }
                .keyboardShortcut(.defaultAction)
                .disabled(!issues.isEmpty || iconImport != nil)
        }
        .padding()
    }

    // MARK: Helpers

    private var dockSelection: Binding<SessionDockIconSelection> {
        Binding(get: {
            switch draft.dockIcon {
            case .automatic: return .automatic
            case .custom: return customPreview == nil ? .automatic : .custom
            }
        }, set: { selection in
            iconError = nil
            switch selection {
            case .automatic: draft.dockIcon = .automatic
            case .custom: draft.dockIcon = .custom(for: draft.id)
            }
        })
    }

    private func pickIcon(_ url: URL) {
        iconError = nil
        iconImport = Task {
            defer { iconImport = nil }
            do {
                let preview = try await Task.detached(priority: .userInitiated) {
                    try SessionDockIconStore.prepare(url)
                }.value
                guard !Task.isCancelled else { return }
                pendingIcon = preview
                customPreview = preview.image
                draft.dockIcon = .custom(for: draft.id)
            } catch {
                iconError = error.localizedDescription
            }
        }
    }

    private func save(using action: (ConnectionProfile) -> Void) {
        var profile = normalized(draft)
        do {
            try iconStore.commit(pendingIcon, to: &profile, replacing: originalDockIcon)
            action(profile)
        } catch {
            section = .connection
            iconError = "保存程序坞图标失败：\(error.localizedDescription)"
        }
    }

    /// Tests the route a connection would pick now, with the draft as it is.
    private func startTest() {
        let snapshot = normalized(draft)
        let selection = SessionRouteSelection.preview(for: snapshot)
        let actual = selection?.actual ?? snapshot
        testRun = EditorTestRun(draft: snapshot, actual: actual,
                                controlPath: speedTestContext(actual, selection?.route).controlPath)
    }

    @ViewBuilder
    private var savedPasswordRow: some View {
        if let saved = savedPasswordBinding {
            LabeledContent("密码") {
                Text(SavedPasswords.hasRDPBinding(saved, for: normalized(draft)) ? "已保存" : "需要重新输入")
                    .foregroundStyle(SoleilTheme.secondaryText)
                Button("删除") {
                    onForgetPassword(.rdp)
                    savedPasswordBinding = nil
                }
                .help("删除已保存的密码")
            }
        }
    }

    private var scaleChoices: [Int] {
        var choices = DisplayOptions.desktopScaleChoices
        if let current = draft.display.desktopScalePercent, !choices.contains(current) {
            choices.append(current)
            choices.sort()
        }
        return choices
    }

    /// Shown off (and disabled) in standard size, which FreeRDP cannot combine
    /// with dynamic resolution; the stored choice comes back with Retina.
    private var dynamicResolutionBinding: Binding<Bool> {
        Binding(
            get: { draft.display.pixelDensity == .retina && draft.display.dynamicResolution },
            set: { draft.display.dynamicResolution = $0 })
    }

    private var presetBinding: Binding<ResolutionPreset?> {
        Binding(
            get: {
                ResolutionOption.presets.first {
                    $0.width == draft.resolution.width && $0.height == draft.resolution.height
                }
            },
            set: { preset in
                guard let preset else { return }
                draft.resolution.width = preset.width
                draft.resolution.height = preset.height
            })
    }

    private var previewRouteProfile: ConnectionProfile {
        let profile = normalized(draft)
        return SessionRouteSelection.preview(for: profile)?.actual ?? profile
    }

    private var previewCommand: String {
        let builder = FreeRDPArgBuilder(supportsTextMode: engineSource == .bundled)
        do {
            let profile = previewRouteProfile.applyingSessionQuality(
                powerSaving: PowerQualityMonitor.currentActivation)
            // The usual tunnel port; another one is used if it is taken.
            let tunnelPort = profile.tunnel.enabled ? SSHTunnelCommand.preferredLocalPort(for: profile.id) : nil
            let preview = try builder.previewArguments(for: profile, screen: SessionCoordinator.currentScreenSize(),
                                                       tunnelPort: tunnelPort,
                                                       supportsExperimentalUDP: engineSource == .bundled)
            let executable = (try? AppSettings.resolveEngine().get().path) ?? EngineLocator.helperExecutableName
            let command = builder.shellCommand(executable: executable, previewArguments: preview,
                                               environment: builder.environment(for: profile))
            guard let tunnelPort else { return command }
            let ssh = SSHTunnelCommand.arguments(for: profile.tunnel, localPort: tunnelPort,
                                                 targetHost: profile.host, targetPort: profile.port,
                                                 networkTuning: profile.experience.networkTuning)
            return "# SSH 隧道\n"
                + ([SSHTunnelCommand.executablePath] + ssh).map(ShellWords.quote).joined(separator: " ")
                + "\n# 会话引擎\n" + command
        } catch let error as ArgumentError {
            return "无法生成命令：\(error.message)"
        } catch {
            return "无法生成命令：\(error.localizedDescription)"
        }
    }

    private func normalized(_ profile: ConnectionProfile) -> ConnectionProfile {
        var copy = profile
        copy.name = copy.name.trimmingCharacters(in: .whitespaces)
        copy.host = copy.host.trimmingCharacters(in: .whitespaces)
        for index in copy.routes.indices {
            copy.routes[index].name = copy.routes[index].name.trimmingCharacters(in: .whitespacesAndNewlines)
            copy.routes[index].host = copy.routes[index].host.trimmingCharacters(in: .whitespaces)
        }
        copy.username = copy.username.trimmingCharacters(in: .whitespaces)
        copy.tunnel.host = copy.tunnel.host.trimmingCharacters(in: .whitespaces)
        copy.tunnel.username = copy.tunnel.username.trimmingCharacters(in: .whitespaces)
        copy.tunnel.jumpHosts = copy.tunnel.jumpHosts.trimmingCharacters(in: .whitespaces)
        copy.tunnel.identityFile = copy.tunnel.identityFile.trimmingCharacters(in: .whitespaces)
        return copy
    }
}

#if DEBUG
#Preview("新建") {
    ConnectionEditorSheet(profile: ConnectionProfile(), isNew: true, onSave: { _ in }, onCancel: {})
}

#Preview("编辑") {
    ConnectionEditorSheet(profile: PreviewData.profiles[1], isNew: false, onSave: { _ in }, onCancel: {})
}

#Preview("多条线路") {
    ConnectionEditorSheet(profile: PreviewData.routedProfile, isNew: false, onSave: { _ in }, onCancel: {})
}
#endif

/// The shared SSH configuration menu for the device editor and library.
struct SSHHostImportMenuItems: View {
    let suggestions: [SSHHostSuggestion]
    let onPick: (SSHHostSuggestion) -> Void

    var body: some View {
        if suggestions.isEmpty {
            Text("SSH 配置中没有主机")
        } else {
            ForEach(suggestions) { item in
                Button(item.menuTitle) { onPick(item) }
            }
        }
    }
}
