import AppKit
import SoleilCore
import SwiftUI
import UniformTypeIdentifiers

/// The "文件" window of one connection: an SFTP browser of its SSH server.
struct FileBrowserWindow: View {
    let profileID: UUID
    let browsers: FileBrowsers
    let library: DeviceListViewModel
    let coordinator: SessionCoordinator
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        FileBrowserView(model: browsers.model(for: profileID), profile: library.profile(id: profileID)) {
            openWindow(id: AppDelegate.mainWindowID)
            coordinator.edit(profileID)
        } onHostInfo: {
            openWindow(id: AppDelegate.hostWindowID, value: profileID)
        } onTerminal: {
            SSHTerminalLauncher.open(library.profile(id: profileID),
                                     controlPath: coordinator.sharedSSHControlPath(for: profileID))
        }
    }
}

struct FileBrowserView: View {
    @Bindable var model: FileBrowserModel
    let profile: ConnectionProfile?
    let onEditConnection: () -> Void
    var onHostInfo: (() -> Void)?
    var onTerminal: (() -> Void)?
    /// Another window on the same host.
    var onNewWindow: (() -> Void)?

    @State private var showsDisks = false
    @State private var selection: Set<RemoteFile.ID> = []
    @State private var sortOrder = [KeyPathComparator(\RemoteFile.name, comparator: .localizedStandard)]
    @State private var dropAction: FileDropAction?
    @State private var isNamingFolder = false
    @State private var folderName = ""
    @State private var renaming: RemoteFile?
    @State private var renameText = ""
    @State private var pendingDeletion: [RemoteFile] = []
    // File browser extras
    @State private var permissionsFor: [RemoteFile] = []
    @State private var copyFiles: [RemoteFile] = []
    @State private var showsSync = false
    @State private var filePage = 0

    var body: some View {
        VStack(spacing: 0) {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if !model.editor.edits.isEmpty {
                Divider()
                RemoteEditListView(editor: model.editor)
            }
            if !model.transfers.isEmpty {
                Divider()
                TransferListView(model: model)
            }
        }
        .frame(minWidth: 620, minHeight: 380)
        .navigationTitle(profile.map { "\($0.name) — 文件" } ?? "文件")
        .navigationSubtitle(subtitle)
        .toolbar { toolbar }
        .onAppear {
            model.isWindowOpen = true
            if model.phase == .idle { model.connect() }
        }
        .onDisappear { model.windowClosed() }
        .onChange(of: model.path) { _, _ in
            selection = []
        }
        .alert("新建文件夹", isPresented: $isNamingFolder) {
            TextField("名称", text: $folderName)
            Button("创建") { model.makeFolder(named: folderName) }
            Button("取消", role: .cancel) {}
        }
        .alert("重命名", isPresented: renamingBinding, presenting: renaming) { file in
            TextField("名称", text: $renameText)
            Button("重命名") { model.rename(file, to: renameText) }
            Button("取消", role: .cancel) {}
        }
        .confirmationDialog(deletionTitle, isPresented: deletionBinding, titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                model.delete(pendingDeletion)
                pendingDeletion = []
            }
            Button("取消", role: .cancel) { pendingDeletion = [] }
        } message: {
            Text("将从 SSH 服务器上直接删除，文件夹连同里面的内容一起删除，无法撤销。")
        }
        .alert("操作失败", isPresented: operationErrorBinding) {
            Button("好") {}
        } message: {
            Text(model.operationError ?? "")
        }
        .alert("以 root 身份\(model.pendingRootAction?.summary ?? "")？", isPresented: rootActionBinding,
               presenting: model.pendingRootAction) { action in
            Button("继续") {
                model.pendingRootAction = nil
                action.run()
            }
            Button("取消", role: .cancel) { model.pendingRootAction = nil }
        }
        .sheet(item: $model.preview) { preview in
            FilePreviewSheet(preview: preview)
        }
        .sheet(isPresented: permissionsBinding) {
            PermissionsSheet(files: permissionsFor, asRoot: model.rootMode) { mode in
                model.changePermissions(permissionsFor, to: mode)
            }
        }
        .sheet(isPresented: copyBinding) {
            CopyToServerSheet(files: copyFiles, targets: model.copyTargets) { target, folder in
                model.copy(copyFiles, to: target, folder: folder)
            }
        }
        .sheet(isPresented: $showsSync) {
            FolderSyncSheet(model: model)
        }
        .onAppear { model.loadPlaces() }
    }

    private var subtitle: String {
        guard let profile else { return "" }
        let base: String = switch model.serverMode {
        case .root: "SFTP · root"
        case .command: "SFTP（命令通道）"
        case .subsystem: "SFTP"
        }
        switch model.route {
        case .sessionTunnel?: return "\(base) · 使用远程会话的 SSH 连接"
        case .ownLogin?: return "\(base) · \(profile.tunnel.summary)"
        case nil: return profile.tunnel.isConfigured ? "\(base) · \(profile.tunnel.summary)" : base
        }
    }

    private var isReady: Bool { model.phase == .ready }

    // MARK: Content

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .idle, .connecting:
            VStack(spacing: 10) {
                ProgressView()
                Text("正在连接 \(profile?.tunnel.summary ?? "")…")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
        case .needsPassword(let message):
            SSHLoginForm(summary: profile?.tunnel.summary ?? "", message: message,
                         remember: $model.rememberPassword, onSubmit: { model.connect(password: $0) },
                         offersSavedPassword: model.savedPasswordLocked, onUseSaved: { model.connect() })
        case let .failed(title, detail):
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 34))
                    .foregroundStyle(SoleilTheme.warning)
                Text(title).font(.headline)
                Text(detail)
                    .font(.callout)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
                    .frame(maxWidth: 440)
                HStack {
                    Button("编辑连接…", action: onEditConnection)
                    Button("重新连接") { model.connect() }
                        .keyboardShortcut(.defaultAction)
                }
            }
            .padding()
        case .ready:
            VStack(spacing: 0) {
                if let error = model.listError {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(SoleilTheme.warning.opacity(0.15))
                }
                table
                PageBar(page: $filePage, paging: filePaging)
            }
            .onChange(of: model.path) { filePage = 0 }
            .onChange(of: sortOrder) { filePage = 0 }
        }
    }

    private var filePaging: Paging {
        Paging(total: model.visibleEntries.count, size: Paging.listSize, requested: filePage)
    }

    private var sortedEntries: [RemoteFile] {
        let sorted = model.visibleEntries.sorted(using: sortOrder)
        return sorted.filter(\.isDirectoryLike) + sorted.filter { !$0.isDirectoryLike }
    }

    private var table: some View {
        Table(of: RemoteFile.self, selection: $selection, sortOrder: $sortOrder) {
            TableColumn("名称", value: \.name, comparator: .localizedStandard) { file in
                HStack(spacing: 6) {
                    Image(nsImage: FileIcons.icon(for: file))
                        .resizable()
                        .frame(width: 16, height: 16)
                    Text(file.name)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if file.kind == .symlink {
                        Image(systemName: "arrow.turn.up.right")
                            .font(.caption2)
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .help("符号链接")
                    }
                }
            }
            .width(min: 180, ideal: 320)
            TableColumn("修改时间", value: \.sortDate) { file in
                Text(file.modified.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? "")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            .width(min: 110, ideal: 150)
            TableColumn("大小", value: \.sortSize) { file in
                Text(file.isDirectoryLike ? "—" : Self.bytes(file.size ?? 0))
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .monospacedDigit()
            }
            .width(min: 60, ideal: 80)
            TableColumn("权限", value: \.permissionsText) { file in
                Text(file.permissionsText)
                    .font(SoleilTheme.monospaced)
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            .width(min: 80, ideal: 90)
        } rows: {
            ForEach(Array(sortedEntries.page(filePaging))) { file in
                TableRow(file).itemProvider { dragProvider(for: file) }
            }
        }
        .contextMenu(forSelectionType: RemoteFile.ID.self) { ids in
            menu(for: files(ids))
        } primaryAction: { ids in
            let chosen = files(ids)
            if chosen.count == 1 { model.openFile(chosen[0]) } else if !chosen.isEmpty { model.download(chosen) }
        }
        .overlay {
            if model.visibleEntries.isEmpty && !model.isLoading {
                Text(model.entries.isEmpty ? "空文件夹" : "只有隐藏文件")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
        }
        .overlay {
            if let dropAction {
                FileDropOverlay(action: dropAction, folder: model.path)
                    .transition(.opacity.combined(with: .scale(scale: 0.98)))
            }
        }
        .animation(SoleilMotion.hover, value: dropAction)
        .onDrop(of: [RemoteFileDrag.type, .fileURL], delegate: FileDropDelegate(
            action: $dropAction,
            sameHost: { [model] drags in
                drags.allSatisfy { model.browsers?.model(windowKey: $0.window)?.profileID == model.profileID }
            },
            perform: { [model] providers, copying in
                Task { @MainActor in
                    if let drags = await RemoteFileDrag.load(from: providers) {
                        model.receive(drags, copying: copying)
                    } else {
                        let urls = await RemoteFileDrag.loadURLs(from: providers)
                        if !urls.isEmpty { model.upload(urls) }
                    }
                }
            }))
        .onDeleteCommand {
            let chosen = files(selection)
            if !chosen.isEmpty { pendingDeletion = chosen }
        }
    }

    /// Drag a row to Finder, the desktop or another app: a file promise the drop fulfils by downloading.
    private func dragProvider(for file: RemoteFile) -> NSItemProvider? {
        guard file.kind != .other else { return nil }
        // Finder appends a type's preferred extension to the suggested name ("a.JPG" + public.jpeg
        // lands as "a.JPG.jpeg"), but not for public.data. So files offer public.data first, which
        // Finder takes, and their real type second for apps that look for it.
        let types: [UTType]
        if file.isDirectoryLike {
            types = [.folder]
        } else if let specific = UTType(filenameExtension: (file.name as NSString).pathExtension),
                  specific != .data {
            types = [.data, specific]
        } else {
            types = [.data]
        }
        let provider = NSItemProvider()
        provider.suggestedName = file.name
        // Another Soleil file window reads this and never asks for the promised download.
        RemoteFileDrag(window: model.windowKey, file: file).register(on: provider)
        let download = DragDownload { [model] in try await model.downloadForDrag(file) }
        for type in types {
            provider.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [],
                                                visibility: .all) { completion in
                let progress = Progress(totalUnitCount: 1)
                Task { @MainActor in
                    do {
                        completion(try await download.url(), false, nil)
                    } catch {
                        completion(nil, false, error)
                    }
                    progress.completedUnitCount = 1
                }
                return progress
            }
        }
        return provider
    }

    private func files(_ ids: Set<RemoteFile.ID>) -> [RemoteFile] {
        sortedEntries.filter { ids.contains($0.id) }
    }

    @ViewBuilder
    private func menu(for files: [RemoteFile]) -> some View {
        if files.isEmpty {
            Button("新建文件夹…", action: startNewFolder)
            Button("上传…", action: chooseUploads)
            if !model.isWindowsServer {
                Button("打包上传…", action: choosePackedUploads)
            }
            Button("同步文件夹…") { showsSync = true }
            Button("刷新", action: model.refresh)
        } else {
            if files.count == 1, files[0].isDirectoryLike {
                Button("打开") { model.open(files[0].path) }
                Divider()
            }
            if files.count == 1, files[0].isDirectoryLike {
                Button(model.favorites.contains(files[0].path) ? "取消收藏" : "收藏此文件夹") {
                    model.toggleFavorite(files[0].path)
                }
                Divider()
            }
            if files.count == 1, files[0].kind == .file {
                if FilePreview.kind(of: files[0].name) != nil {
                    Button("预览") { model.showPreview(files[0]) }
                }
                if !model.rootMode {
                    RemoteEditMenu(file: files[0], editor: model.editor)
                }
                if RemoteFileScripts.isArchive(files[0].name) {
                    Button("解压到同名文件夹") { model.extract(files[0]) }
                }
                if model.environment.canFollowLog(model.profileID) {
                    Button("跟踪日志") { _ = model.environment.followLog(model.profileID, files[0].path) }
                }
                Divider()
            }
            Button("下载到“下载”文件夹") { model.download(files) }
            Button("下载到…") { chooseDownloadFolder(for: files) }
            if files.contains(where: \.isDirectoryLike), !model.isWindowsServer {
                Button("打包下载（适合大量小文件）") { model.downloadPacked(files) }
            }
            if !model.copyTargets.isEmpty {
                Button("复制到另一台服务器…") { copyFiles = files }
            }
            if profile?.devices.transferFolder == true {
                Button("发送到远程桌面") { model.sendToRemoteDesktop(files) }
                    .help("在远程电脑的“此电脑”中打开 Soleil")
            } else {
                Button("发送到远程桌面（需在连接设置里开启中转文件夹）") {}
                    .disabled(true)
            }
            Divider()
            if files.count == 1 {
                Button("重命名…") {
                    renameText = files[0].name
                    renaming = files[0]
                }
            }
            Button("修改权限…") { permissionsFor = files }
            Button(files.count == 1 ? "拷贝路径" : "拷贝 \(files.count) 个路径") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(files.map(\.path).joined(separator: "\n"), forType: .string)
            }
            Divider()
            Button("删除…", role: .destructive) { pendingDeletion = files }
        }
    }

    // MARK: Toolbar

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .navigation) {
            Button(action: model.goUp) {
                Label("上一级", systemImage: "chevron.up")
            }
            .disabled(!isReady || model.path == "/")
            .help("上一级文件夹")
            Button(action: model.goHome) {
                Label("个人文件夹", systemImage: "house")
            }
            .disabled(!isReady)
            .help("登录后的个人文件夹")
            Menu {
                Button(model.favorites.contains(model.path) ? "取消收藏当前文件夹" : "收藏当前文件夹") {
                    model.toggleFavorite(model.path)
                }
                .disabled(model.path.isEmpty)
                if !model.favorites.isEmpty {
                    Section("收藏") {
                        ForEach(model.favorites, id: \.self) { folder in
                            Button(folder) { model.open(folder) }
                        }
                    }
                }
                if !model.recent.isEmpty {
                    Section("最近访问") {
                        ForEach(model.recent, id: \.self) { folder in
                            Button(folder) { model.open(folder) }
                        }
                    }
                }
            } label: {
                Label("收藏和最近", systemImage: model.favorites.contains(model.path) ? "star.fill" : "star")
            }
            .disabled(!isReady)
            .help("收藏的文件夹和最近访问")
            Button { showsDisks.toggle() } label: {
                Label("磁盘", systemImage: "externaldrive")
            }
            .disabled(!isReady)
            .help("服务器上的磁盘：打开、挂载、推出")
            .popover(isPresented: $showsDisks, arrowEdge: .bottom) {
                RemoteDisksPanel(model: model) { showsDisks = false }
            }
        }
        ToolbarItem(placement: .principal) {
            PathBreadcrumbBar(path: model.path, isEnabled: isReady, isRoot: model.rootMode) { model.open($0) }
                .help("⌘L 输入路径")
        }
        ToolbarItemGroup(placement: .primaryAction) {
            if let onHostInfo {
                Button(action: onHostInfo) {
                    Label("主机信息", systemImage: "info.circle")
                }
                .help("主机信息、电源和远程桌面服务")
            }
            if let onNewWindow {
                Button(action: onNewWindow) {
                    Label("新窗口", systemImage: "macwindow.badge.plus")
                }
                .keyboardShortcut("n", modifiers: [.command, .option])
                .help("新文件窗口（⌥⌘N）")
            }
            if let onTerminal {
                Button(action: onTerminal) {
                    Label("在终端中打开 SSH", systemImage: "terminal")
                }
                .help("在终端中登录这台 SSH 服务器")
            }
            Button(action: model.refresh) {
                Label("刷新", systemImage: "arrow.clockwise")
            }
            .disabled(!isReady)
            .keyboardShortcut("r")
            Toggle(isOn: $model.showHidden) {
                Label("显示隐藏文件", systemImage: model.showHidden ? "eye" : "eye.slash")
            }
            .help("显示以“.”开头的文件")
            if !model.isWindowsServer {
                Toggle(isOn: Binding(get: { model.rootMode }, set: { model.setRootMode($0) })) {
                    Label("以 root 身份", systemImage: model.rootMode ? "lock.open.fill" : "lock")
                }
                .help("以 root 身份管理文件（sudo -n）")
                .disabled(model.phase == .connecting)
            }
            Button { showsSync = true } label: {
                Label("同步文件夹", systemImage: "arrow.triangle.2.circlepath")
            }
            .disabled(!isReady)
            .help("在本机文件夹和远程文件夹之间同步")
            Button(action: startNewFolder) {
                Label("新建文件夹", systemImage: "folder.badge.plus")
            }
            .disabled(!isReady)
            .keyboardShortcut("n", modifiers: [.command, .shift])
            Button(action: chooseUploads) {
                Label("上传", systemImage: "square.and.arrow.up")
            }
            .disabled(!isReady)
            .help("上传到当前位置")
            Button {
                model.download(files(selection))
            } label: {
                Label("下载", systemImage: "square.and.arrow.down")
            }
            .disabled(!isReady || selection.isEmpty)
            .help("下载选中的项目到“下载”文件夹")
        }
    }

    // MARK: Actions

    private func startNewFolder() {
        folderName = "新建文件夹"
        isNamingFolder = true
    }

    private func chooseUploads() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = true
        panel.prompt = "上传"
        panel.message = "选择要上传到 \(model.path) 的文件或文件夹"
        guard panel.runModal() == .OK else { return }
        model.upload(panel.urls)
    }

    private func choosePackedUploads() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = true
        panel.prompt = "打包上传"
        panel.message = "打包后上传到 \(model.path) 并在服务器上解开"
        guard panel.runModal() == .OK else { return }
        model.uploadPacked(panel.urls)
    }

    private func chooseDownloadFolder(for files: [RemoteFile]) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.directoryURL = FileBrowserModel.localDownloadsFolder
        panel.prompt = "下载到这里"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        model.download(files, into: url)
    }

    // MARK: Bindings

    private var renamingBinding: Binding<Bool> {
        Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })
    }

    private var deletionBinding: Binding<Bool> {
        Binding(get: { !pendingDeletion.isEmpty }, set: { if !$0 { pendingDeletion = [] } })
    }

    private var deletionTitle: String {
        pendingDeletion.count == 1 ? "删除“\(pendingDeletion[0].name)”？" : "删除 \(pendingDeletion.count) 个项目？"
    }

    private var rootActionBinding: Binding<Bool> {
        Binding(get: { model.pendingRootAction != nil }, set: { if !$0 { model.pendingRootAction = nil } })
    }

    private var permissionsBinding: Binding<Bool> {
        Binding(get: { !permissionsFor.isEmpty }, set: { if !$0 { permissionsFor = [] } })
    }

    private var copyBinding: Binding<Bool> {
        Binding(get: { !copyFiles.isEmpty }, set: { if !$0 { copyFiles = [] } })
    }

    private var operationErrorBinding: Binding<Bool> {
        Binding(get: { model.operationError != nil }, set: { if !$0 { model.operationError = nil } })
    }

    static func bytes(_ count: UInt64) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(clamping: count), countStyle: .file)
    }
}

extension RemoteFile {
    /// Folders sort as 0 bytes.
    var sortSize: UInt64 { isDirectoryLike ? 0 : size ?? 0 }
    var sortDate: Date { modified ?? .distantPast }
}

/// Finder icons by file type, cached per extension.
@MainActor
enum FileIcons {
    private static var cache: [String: NSImage] = [:]

    static func icon(for file: RemoteFile) -> NSImage {
        let ext = (file.name as NSString).pathExtension.lowercased()
        let key = file.isDirectoryLike ? "/folder" : ext
        if let icon = cache[key] { return icon }
        let type = file.isDirectoryLike ? UTType.folder : (UTType(filenameExtension: ext) ?? .data)
        let icon = NSWorkspace.shared.icon(for: type)
        cache[key] = icon
        return icon
    }
}

/// Asks for the SSH password inside the file window. The value stays in this
/// view until submitted and is cleared right after.
struct SSHLoginForm: View {
    let summary: String
    let message: String?
    /// Hidden when the password is used once and never saved.
    let remember: Binding<Bool>?
    let onSubmit: (String) -> Void
    /// "使用已保存的密码", shown when identity was not verified for it.
    var offersSavedPassword = false
    var onUseSaved: () -> Void = {}

    @State private var password = ""
    @FocusState private var isFocused: Bool

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.shield")
                .font(.system(size: 34))
                .foregroundStyle(SoleilTheme.secondaryText)
            Text("登录 \(summary)")
                .font(.headline)
            if let message {
                Label(message, systemImage: "exclamationmark.triangle")
                    .font(.callout)
                    .foregroundStyle(SoleilTheme.warning)
            }
            SecureField("SSH 密码", text: $password)
                .textFieldStyle(.roundedBorder)
                .frame(width: 260)
                .focused($isFocused)
                .onSubmit(submit)
            if let remember {
                Toggle("在钥匙串中记住 SSH 密码", isOn: remember)
                    .toggleStyle(.checkbox)
            }
            HStack {
                if offersSavedPassword {
                    Button("使用已保存的密码", action: onUseSaved)
                }
                Button("登录", action: submit)
                    .keyboardShortcut(.defaultAction)
                    .disabled(password.isEmpty)
            }
        }
        .frame(maxWidth: 380)
        .padding()
        .onAppear { isFocused = true }
        .onDisappear { password = "" }
    }

    private func submit() {
        guard !password.isEmpty else { return }
        let value = password
        password = ""
        onSubmit(value)
    }
}

// MARK: - Transfers

/// One download per drag, however many of the drag's types the drop asks for.
@MainActor
private final class DragDownload {
    private let start: @MainActor () async throws -> URL
    private var task: Task<URL, Error>?

    init(_ start: @escaping @MainActor () async throws -> URL) { self.start = start }

    func url() async throws -> URL {
        if let task { return try await task.value }
        let task = Task { try await start() }
        self.task = task
        return try await task.value
    }
}

private struct TransferListView: View {
    let model: FileBrowserModel
    @State private var page = 0

    var body: some View {
        let paging = Paging(total: model.transfers.count, size: Paging.listSize, requested: page)
        let shown = Array(Array(model.transfers.reversed()).page(paging))
        return VStack(spacing: 0) {
            HStack {
                Text("传输")
                    .font(.headline)
                Spacer()
                Toggle("传完比对 SHA-256", isOn: Bindable(model).verifyChecksums)
                    .toggleStyle(.checkbox)
                    .controlSize(.small)
                Button("清除已完成", action: model.clearFinished)
                    .controlSize(.small)
                    .disabled(!model.transfers.contains { !$0.isActive })
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            if let cap = model.yieldCap {
                TransferYieldBanner(cap: cap, session: model.yieldingTo, onSkip: model.skipYielding)
            }
            Divider()
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(shown) { transfer in
                        TransferRow(transfer: transfer, model: model)
                        Divider()
                    }
                }
            }
            .frame(height: min(CGFloat(shown.count) * 54, 190))
            PageBar(page: $page, paging: paging)
            .animation(SoleilMotion.layout, value: model.transfers.count)
        }
        .background(.bar)
    }
}

private struct TransferRow: View {
    let transfer: FileTransfer
    let model: FileBrowserModel

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.title3)
                .foregroundStyle(iconColor)
                .contentTransition(.symbolEffect(.replace))
            VStack(alignment: .leading, spacing: 3) {
                Text(transfer.name)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if transfer.state == .running || transfer.state == .preparing {
                    TransferProgressBar(fraction: transfer.state == .preparing ? nil : transfer.fraction)
                        .transition(.opacity)
                }
                Text(statusText)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(statusText)
            }
            Spacer(minLength: 8)
            if transfer.isActive {
                Button {
                    model.cancel(transfer)
                } label: {
                    Image(systemName: "xmark.circle.fill")
                }
                .buttonStyle(.borderless)
                .help("取消")
                .accessibilityLabel("取消传输\(transfer.name)")
            } else if transfer.isDragOut {
                EmptyView()
            } else if transfer.state == .finished {
                Button {
                    model.reveal(transfer)
                } label: {
                    Image(systemName: "magnifyingglass.circle.fill")
                }
                .buttonStyle(.borderless)
                .help(transfer.direction == .download ? "在 Finder 中显示" : "在远程打开所在文件夹")
                .accessibilityLabel(transfer.direction == .download ? "在 Finder 中显示" : "在远程打开所在文件夹")
            } else {
                Button {
                    model.retry(transfer)
                } label: {
                    Image(systemName: transfer.resume.hasProgress ? "play.circle.fill" : "arrow.clockwise.circle.fill")
                }
                .buttonStyle(.borderless)
                .help(transfer.resume.hasProgress ? "继续（从断点接着传）" : "重试")
                .accessibilityLabel(transfer.resume.hasProgress ? "继续传输\(transfer.name)" : "重试传输\(transfer.name)")
            }
        }
        .font(.callout)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .animation(SoleilMotion.hover, value: transfer.state)
    }

    /// The direction while it runs; a check once it is done, a cross when it failed.
    private var symbol: String {
        if case .mismatched? = transfer.verification { return "exclamationmark.circle.fill" }
        switch transfer.state {
        case .finished: return "checkmark.circle.fill"
        case .failed: return "xmark.circle.fill"
        default: return transfer.direction == .download ? "arrow.down.circle" : "arrow.up.circle"
        }
    }

    private var iconColor: Color {
        if case .mismatched? = transfer.verification { return SoleilTheme.danger }
        switch transfer.state {
        case .failed: return SoleilTheme.danger
        case .cancelled: return SoleilTheme.secondaryText
        case .finished: return .green
        default: return SoleilTheme.accent
        }
    }

    private var statusText: String {
        let bytes = FileBrowserView.bytes
        switch transfer.state {
        case .waiting where transfer.resume.hasProgress:
            return "连接中断，恢复后从 \(bytes(transfer.bytesDone)) 处继续 · \(transfer.destinationText)"
        case .waiting:
            return "等待中 · \(transfer.destinationText)"
        case .preparing:
            return "正在统计文件…"
        case .running:
            var parts = ["\(bytes(transfer.bytesDone)) / \(bytes(transfer.totalBytes))"]
            if let speed = transfer.bytesPerSecond {
                parts.append("\(bytes(UInt64(speed)))/s")
                if speed > 0, transfer.totalBytes > transfer.bytesDone {
                    let remaining = Double(transfer.totalBytes - transfer.bytesDone) / speed
                    parts.append("剩余 " + Duration.seconds(remaining).formatted(.units(allowed: [.hours, .minutes, .seconds],
                                                                                       width: .narrow, maximumUnitCount: 2)))
                }
            }
            if transfer.fileCount > 1 {
                parts.append("\(transfer.filesDone)/\(transfer.fileCount) 个文件")
            }
            if transfer.resumedBytes > 0 { parts.append("已从断点继续") }
            return parts.joined(separator: " · ")
        case .finished:
            var text = "完成 · \(bytes(transfer.totalBytes)) · \(transfer.destinationText)"
            if let path = transfer.resultPath { text = "完成 · \(bytes(transfer.totalBytes)) · \(path)" }
            if transfer.isDragOut {
                text = "完成 · \(bytes(transfer.totalBytes)) · 已交给访达或其他 App"
            } else if let url = transfer.resultURL {
                text = "完成 · \(bytes(transfer.totalBytes)) · \((url.path as NSString).abbreviatingWithTildeInPath)"
            }
            if transfer.skipped > 0 { text += " · 跳过 \(transfer.skipped) 个链接或特殊文件" }
            switch transfer.verification {
            case .checking?: text = "正在比对 SHA-256… · " + text
            case .matched(let count)?: text = (count > 1 ? "SHA-256 一致（\(count) 个文件）· " : "SHA-256 一致 · ") + text
            case .mismatched(let paths)?: text = "SHA-256 不一致：\(paths.joined(separator: "、")) · " + text
            case .unavailable(let reason)?: text = "没能比对 SHA-256（\(reason)）· " + text
            case nil: break
            }
            return text
        case .failed(let message):
            return "失败：\(message)"
        case .cancelled:
            return "已取消"
        }
    }
}
