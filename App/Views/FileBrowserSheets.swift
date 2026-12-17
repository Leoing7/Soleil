import AppKit
import SoleilCore
import PDFKit
import SwiftUI

// Preview, permissions, copy to another server and folder sync.

struct FilePreviewSheet: View {
    let preview: FilePreview
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Image(nsImage: FileIcons.icon(for: preview.file))
                    .resizable()
                    .frame(width: 18, height: 18)
                Text(preview.file.name)
                    .font(.headline)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if preview.truncated {
                    Text("只显示开头部分")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.secondaryText)
                }
                Spacer()
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(12)
            Divider()
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: 640, idealWidth: 820, minHeight: 440, idealHeight: 620)
    }

    @ViewBuilder
    private var content: some View {
        switch preview.content {
        case .loading:
            ProgressView()
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle")
                .foregroundStyle(SoleilTheme.secondaryText)
        case .text(let text):
            ScrollView([.vertical, .horizontal]) {
                Text(text)
                    .font(SoleilTheme.monospaced)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
                    .padding(12)
            }
        case .image(let image):
            ScrollView([.vertical, .horizontal]) {
                Image(nsImage: image)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: min(image.size.width, 1600), maxHeight: min(image.size.height, 1200))
                    .padding(12)
            }
        case .pdf(let data):
            PDFPreview(data: data)
        case .table(let rows):
            CSVPreview(rows: rows)
        }
    }
}

private struct PDFPreview: NSViewRepresentable {
    let data: Data

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.document = PDFDocument(data: data)
        return view
    }

    func updateNSView(_ view: PDFView, context: Context) {}
}

private struct CSVPreview: View {
    let rows: [[String]]

    var body: some View {
        let columns = rows.map(\.count).max() ?? 0
        ScrollView([.vertical, .horizontal]) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                ForEach(rows.indices, id: \.self) { index in
                    GridRow {
                        ForEach(0..<columns, id: \.self) { column in
                            Text(column < rows[index].count ? rows[index][column] : "")
                                .font(index == 0 ? .callout.bold() : .callout)
                                .lineLimit(1)
                                .frame(minWidth: 60, maxWidth: 280, alignment: .leading)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(index % 2 == 0 ? Color.clear : Color.primary.opacity(0.04))
                                .help(column < rows[index].count ? rows[index][column] : "")
                        }
                    }
                }
            }
            .textSelection(.enabled)
            .padding(8)
        }
    }
}

struct PermissionsSheet: View {
    let files: [RemoteFile]
    var asRoot = false
    let onApply: (UInt32) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var mode: UInt32 = 0o644
    @State private var octal = "644"

    private let rows: [(String, UInt32)] = [("所有者", 6), ("群组", 3), ("其他人", 0)]
    private let bits: [(String, UInt32)] = [("读", 4), ("写", 2), ("执行", 1)]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(files.count == 1 ? "修改“\(files[0].name)”的权限" : "修改 \(files.count) 个项目的权限")
                .font(.headline)
            Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
                ForEach(rows, id: \.1) { row in
                    GridRow {
                        Text(row.0)
                        ForEach(bits, id: \.1) { bit in
                            Toggle(bit.0, isOn: binding(bit.1 << row.1))
                                .toggleStyle(.checkbox)
                        }
                    }
                }
            }
            HStack {
                Text("数字形式")
                TextField("644", text: $octal)
                    .font(SoleilTheme.monospaced)
                    .frame(width: 70)
                    .onSubmit(readOctal)
                    .onChange(of: octal) { _, _ in readOctal() }
            }
            HStack {
                Spacer()
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(asRoot ? "以 root 身份修改" : "修改") {
                    onApply(mode)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 380)
        .onAppear {
            if let first = files.first, let permissions = first.permissions { mode = permissions & 0o777 }
            octal = String(mode, radix: 8)
        }
    }

    private func binding(_ bit: UInt32) -> Binding<Bool> {
        Binding(get: { mode & bit != 0 }, set: { on in
            mode = on ? mode | bit : mode & ~bit
            octal = String(mode, radix: 8)
        })
    }

    private func readOctal() {
        guard let value = UInt32(octal, radix: 8), value <= 0o7777 else { return }
        mode = value
    }
}

struct CopyToServerSheet: View {
    let files: [RemoteFile]
    let targets: [(id: UUID, name: String)]
    let onCopy: (UUID, String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var target: UUID?
    @State private var folder = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(files.count == 1 ? "把“\(files[0].name)”复制到另一台服务器" : "把 \(files.count) 个项目复制到另一台服务器")
                .font(.headline)
            Form {
                Picker("目标", selection: $target) {
                    Text("请选择").tag(UUID?.none)
                    ForEach(targets, id: \.id) { target in
                        Text(target.name).tag(UUID?.some(target.id))
                    }
                }
                TextField("文件夹", text: $folder, prompt: Text("个人文件夹"))
            }
            HStack {
                Spacer()
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("复制") {
                    if let target { onCopy(target, folder.trimmingCharacters(in: .whitespaces)) }
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(target == nil)
            }
        }
        .padding(20)
        .frame(width: 440)
    }
}

struct FolderSyncSheet: View {
    let model: FileBrowserModel
    @Environment(\.dismiss) private var dismiss
    @AppStorage("fileSyncDirection") private var direction: FolderSync.Direction = .upload
    @AppStorage("fileSyncGitIgnore") private var useGitIgnore = true
    @State private var deleteExtra = false
    @State private var localFolder: URL?
    @State private var remoteFolder = ""
    @State private var state: SyncState = .idle

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("同步文件夹")
                .font(.headline)
            Form {
                Picker("方向", selection: $direction) {
                    Text("本机 → 服务器").tag(FolderSync.Direction.upload)
                    Text("服务器 → 本机").tag(FolderSync.Direction.download)
                }
                .pickerStyle(.segmented)
                LabeledContent("本机文件夹") {
                    HStack {
                        Text(localFolder.map { ($0.path as NSString).abbreviatingWithTildeInPath } ?? "未选择")
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .foregroundStyle(localFolder == nil ? SoleilTheme.secondaryText : .primary)
                        Button("选择…", action: chooseLocal)
                    }
                }
                TextField("远程文件夹", text: $remoteFolder)
                Toggle("按 .gitignore 跳过文件", isOn: $useGitIgnore)
                Toggle("删除目标里多出来的文件", isOn: $deleteExtra)
            }
            .disabled(isBusy)
            .onChange(of: direction) { _, _ in state = .idle }
            .onChange(of: deleteExtra) { _, _ in state = .idle }
            .onChange(of: useGitIgnore) { _, _ in state = .idle }
            .onChange(of: remoteFolder) { _, _ in state = .idle }

            status
                .frame(maxWidth: .infinity, minHeight: 160, maxHeight: 280, alignment: .topLeading)

            HStack {
                Spacer()
                Button(isFinished ? "完成" : "取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .disabled(isRunning)
                if case .ready(let plan) = state, !plan.items.isEmpty {
                    Button(model.rootMode && direction == .upload ? "以 root 身份开始同步" : "开始同步") { start(plan) }
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("预览") { Task { await scan() } }
                        .keyboardShortcut(.defaultAction)
                        .disabled(localFolder == nil || remoteFolder.isEmpty || isBusy)
                }
            }
        }
        .padding(20)
        .frame(width: 560)
        .onAppear { remoteFolder = model.path }
    }

    @ViewBuilder
    private var status: some View {
        switch state {
        case .idle:
            EmptyView()
        case .scanning:
            HStack {
                ProgressView().controlSize(.small)
                Text("正在比较两边的文件…")
            }
        case .ready(let plan):
            VStack(alignment: .leading, spacing: 6) {
                Text(summary(plan))
                if plan.items.isEmpty {
                    Text("两边已经一致。").foregroundStyle(SoleilTheme.secondaryText)
                } else {
                    PagedList(plan.items) { item in
                        HStack {
                            Text(title(item.action))
                                .font(.caption)
                                .foregroundStyle(item.action == .delete ? SoleilTheme.danger : SoleilTheme.secondaryText)
                                .frame(width: 34, alignment: .leading)
                            Text(item.path + (item.isDirectory ? "/" : ""))
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            if !item.isDirectory && item.action != .delete {
                                Text(FileBrowserView.bytes(item.size))
                                    .foregroundStyle(SoleilTheme.secondaryText)
                                    .monospacedDigit()
                            }
                        }
                        .font(.callout)
                    }
                    .listStyle(.bordered)
                }
            }
        case let .running(done, total):
            VStack(alignment: .leading) {
                ProgressView(value: Double(done), total: Double(max(total, 1)))
                Text("正在同步 \(done)/\(total)")
            }
        case .finished(let message):
            Label(message, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(SoleilTheme.danger)
        }
    }

    private var isRunning: Bool { if case .running = state { true } else { false } }
    private var isBusy: Bool {
        switch state {
        case .scanning, .running: true
        default: false
        }
    }
    private var isFinished: Bool { if case .finished = state { true } else { false } }

    private func summary(_ plan: FolderSync) -> String {
        var parts = ["新增 \(plan.count(.create))", "更新 \(plan.count(.update))"]
        if plan.count(.delete) > 0 { parts.append("删除 \(plan.count(.delete))") }
        parts.append("不变 \(plan.unchanged)")
        if plan.ignored > 0 { parts.append("跳过 \(plan.ignored)") }
        return parts.joined(separator: " · ") + " · 共 \(FileBrowserView.bytes(plan.totalBytes))"
    }

    private func title(_ action: FolderSync.Action) -> String {
        switch action {
        case .create: "新增"
        case .update: "更新"
        case .delete: "删除"
        }
    }

    private func chooseLocal() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.prompt = "选择"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        localFolder = url
        state = .idle
    }

    private func scan() async {
        guard let localFolder else { return }
        state = .scanning
        switch await model.planSync(local: localFolder, remote: remoteFolder, direction: direction,
                                    deleteExtra: deleteExtra, useGitIgnore: useGitIgnore) {
        case .success(let plan): state = .ready(plan)
        case .failure(let error): state = .failed(error.localizedDescription)
        }
    }

    private func start(_ plan: FolderSync) {
        guard let localFolder else { return }
        model.runSync(plan, local: localFolder, remote: remoteFolder) { state = $0 }
    }
}

/// 磁盘: the server's disks. A row opens its folder; unmounted ones mount, external ones eject.
struct RemoteDisksPanel: View {
    let model: FileBrowserModel
    let close: () -> Void
    @State private var pendingEject: RemoteDisk?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("磁盘").font(.headline)
                Spacer()
                Button { model.loadDisks() } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.borderless)
                    .help("刷新")
                    .disabled(model.disks == .loading)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            Divider()
            content
        }
        .frame(width: 360)
        .onAppear { model.loadDisks() }
        .confirmationDialog("推出“\(pendingEject?.name ?? "")”？", isPresented: Binding(
            get: { pendingEject != nil }, set: { if !$0 { pendingEject = nil } }), titleVisibility: .visible) {
            Button("推出") {
                if let disk = pendingEject { model.release(disk) }
                pendingEject = nil
            }
        } message: {
            Text("同一块硬盘上的 \((pendingEject?.alsoEjects ?? []).joined(separator: "、")) 也会一起推出。")
        }
    }

    @ViewBuilder
    private var content: some View {
        switch model.disks {
        case .idle, .loading:
            ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(20)
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle")
                .foregroundStyle(SoleilTheme.warning)
                .padding(14)
        case .loaded(let disks) where disks.isEmpty:
            Text("没有找到磁盘").foregroundStyle(SoleilTheme.secondaryText).padding(14)
        case .loaded(let disks):
            ScrollView {
                VStack(spacing: 2) {
                    ForEach(disks) { row($0) }
                }
                .padding(6)
            }
            .frame(maxHeight: 420)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func row(_ disk: RemoteDisk) -> some View {
        HStack(spacing: 10) {
            Image(systemName: symbol(disk.kind))
                .font(.title3)
                .foregroundStyle(disk.mountPoint == nil ? SoleilTheme.secondaryText : SoleilTheme.accent)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(disk.name).lineLimit(1)
                Text(detail(disk))
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let size = disk.size, let free = disk.available, size > 0 {
                    ProgressView(value: Double(size - free), total: Double(size))
                        .controlSize(.mini)
                        .tint(Double(free) / Double(size) < 0.1 ? SoleilTheme.warning : SoleilTheme.accent)
                }
            }
            Spacer(minLength: 6)
            actions(disk)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .contentShape(Rectangle())
        .onTapGesture {
            guard let point = disk.mountPoint else { return }
            model.open(point)
            close()
        }
        .help(disk.mountPoint.map { "打开 \($0)" } ?? "未挂载")
    }

    @ViewBuilder
    private func actions(_ disk: RemoteDisk) -> some View {
        if model.diskBusy == disk.id {
            ProgressView().controlSize(.small)
        } else if disk.canMount {
            Button("挂载") { model.mount(disk) }
                .controlSize(.small)
                .disabled(model.diskBusy != nil)
        } else if disk.release != nil {
            Button {
                if disk.alsoEjects.isEmpty { model.release(disk) } else { pendingEject = disk }
            } label: {
                Image(systemName: "eject")
            }
            .buttonStyle(.borderless)
            .help("推出“\(disk.name)”")
            .accessibilityLabel("推出\(disk.name)")
            .disabled(model.diskBusy != nil)
        }
    }

    private func symbol(_ kind: RemoteDisk.Kind) -> String {
        switch kind {
        case .system, .local: return "internaldrive"
        case .external: return "externaldrive"
        case .network: return "network"
        }
    }

    private func detail(_ disk: RemoteDisk) -> String {
        let bytes = { (value: Int64) in ByteCountFormatter.string(fromByteCount: value, countStyle: .file) }
        guard let point = disk.mountPoint else {
            return disk.size.map { "未挂载 · \(bytes($0))" } ?? "未挂载"
        }
        if let size = disk.size, let free = disk.available {
            return "\(point) · 可用 \(bytes(free)) / \(bytes(size))"
        }
        return point
    }
}
