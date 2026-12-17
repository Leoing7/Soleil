import AppKit
import SoleilCore
import SwiftUI
import UniformTypeIdentifiers

/// "编辑" and "用…编辑" in the file list's context menu.
struct RemoteEditMenu: View {
    let file: RemoteFile
    let editor: RemoteEditor

    var body: some View {
        Button("编辑") { editor.edit(file, with: nil) }
        Menu("用…编辑") {
            ForEach(RemoteEditor.applications(for: file), id: \.self) { app in
                Button(FileManager.default.displayName(atPath: app.path)) { editor.edit(file, with: app) }
            }
            Divider()
            Button("其他应用…") { chooseApplication() }
        }
    }

    private func chooseApplication() {
        let panel = NSOpenPanel()
        panel.directoryURL = URL(fileURLWithPath: "/Applications")
        panel.allowedContentTypes = [.application]
        panel.prompt = "用它编辑"
        guard panel.runModal() == .OK, let app = panel.url else { return }
        editor.edit(file, with: app)
    }
}

/// The files being edited, above the transfer list.
struct RemoteEditListView: View {
    let editor: RemoteEditor

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("正在编辑")
                    .font(.headline)
                Spacer()
                Text("在本机保存后自动传回")
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            if let error = editor.error {
                HStack {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.warning)
                    Spacer()
                    Button("好") { editor.error = nil }
                        .controlSize(.small)
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 6)
            }
            Divider()
            ForEach(editor.edits) { edit in
                RemoteEditRow(edit: edit, editor: editor)
                Divider()
            }
        }
        .background(.bar)
    }
}

private struct RemoteEditRow: View {
    let edit: RemoteEdit
    let editor: RemoteEditor

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.title3)
                .foregroundStyle(edit.state == .conflict || isFailed ? SoleilTheme.warning : SoleilTheme.accent)
            VStack(alignment: .leading, spacing: 2) {
                Text(edit.name)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(statusText)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(2)
                    .help(edit.remotePath)
            }
            Spacer(minLength: 8)
            switch edit.state {
            case .conflict:
                Button("覆盖") { editor.overwrite(edit) }
                    .help("用本机版本替换远程文件")
                Button("另存为副本") { editor.saveAsCopy(edit) }
                    .help("在同一文件夹另存副本")
                Button("放弃") { editor.skip(edit) }
                    .help("不传回这次修改")
            case .failed, .skipped:
                Button("传回") { editor.sendNow(edit) }
            default:
                EmptyView()
            }
            Button {
                editor.showInFinder(edit)
            } label: {
                Image(systemName: "magnifyingglass.circle.fill")
            }
            .buttonStyle(.borderless)
            .help("在 Finder 中显示本地副本")
            .accessibilityLabel("在 Finder 中显示本地副本")
            .disabled(edit.state == .downloading)
            Button {
                editor.stop(edit)
            } label: {
                Image(systemName: "xmark.circle.fill")
            }
            .buttonStyle(.borderless)
            .help(edit.hasUnsentChanges ? "停止编辑并丢弃还没传回的修改" : "停止编辑并删除本地副本")
            .accessibilityLabel("停止编辑")
        }
        .controlSize(.small)
        .font(.callout)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
    }

    private var isFailed: Bool {
        if case .failed = edit.state { return true }
        return false
    }

    private var icon: String {
        switch edit.state {
        case .downloading, .uploading: return "arrow.triangle.2.circlepath.circle"
        case .conflict: return "exclamationmark.triangle"
        case .failed: return "exclamationmark.circle"
        default: return "pencil.circle"
        }
    }

    private var statusText: String {
        switch edit.state {
        case .downloading: return "正在下载…"
        case .synced(nil): return "已打开 · \(edit.remotePath)"
        case .synced(let date?): return "已传回 \(date.formatted(date: .omitted, time: .standard)) · \(edit.remotePath)"
        case .uploading: return "正在传回…"
        case .conflict: return "远程文件已被修改或删除"
        case .skipped: return "这次修改没有传回"
        case .failed(let message): return "没能传回：\(message)"
        }
    }
}
