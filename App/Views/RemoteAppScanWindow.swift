import AppKit
import SoleilCore
import SwiftUI

/// "扫描 Windows 上的程序" for one device (`RemoteAppScanModel`).
struct RemoteAppScanWindow: View {
    let profileID: UUID
    let scans: RemoteAppScans

    var body: some View {
        RemoteAppScanView(model: scans.model(for: profileID))
    }
}

struct RemoteAppScanView: View {
    @Bindable var model: RemoteAppScanModel
    @Environment(\.dismiss) private var dismiss
    @State private var importing = false
    @State private var importResult: String?

    private var deviceName: String { model.profile?.name ?? "远程设备" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("扫描“\(deviceName)”上的程序")
                .font(.title3.bold())
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            footer
        }
        .padding(20)
        .frame(minWidth: 520, idealWidth: 580, minHeight: 460, idealHeight: 620)
        .navigationTitle("扫描远程程序")
        .sheet(isPresented: $importing) {
            if let profile = model.profile {
                VStack(alignment: .leading, spacing: 12) {
                    ScrollView {
                        PublishedAppImportView(profile: profile, disabled: !model.canImportApps) { apps in
                            let added = model.addImportedApps(apps, for: profile)
                            importResult = added > 0 ? "已添加 \(added) 个远程程序。" : "本次没有新增程序。"
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    HStack {
                        if let importResult { Text(importResult).font(.caption) }
                        Spacer()
                        Button("完成") { importing = false }
                            .keyboardShortcut(.cancelAction)
                    }
                }
                .padding(20)
                .frame(minWidth: 510, idealWidth: 560, minHeight: 320, idealHeight: 490)
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .idle:
            introduction
        case .connecting:
            progress("正在以远程程序方式连接…", detail: "需要密码时请在主窗口输入。")
        case .scanning:
            progress("正在读取开始菜单和图标…", detail: "通常要 10 到 30 秒。")
        case let .failed(title, detail):
            VStack(spacing: 10) {
                Label(title, systemImage: "exclamationmark.triangle")
                    .font(.headline)
                Text(detail)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
                if model.canReadStartMenuOverSSH {
                    Button("通过 SSH 读取开始菜单", action: model.readStartMenuOverSSH)
                }
                Button("重试") { model.start() }
            }
            .padding()
        case .finished:
            results
        }
    }

    private var introduction: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("读取 Windows 开始菜单里的程序和图标。")
            if model.hasRemoteAppSession {
                Text("在已打开的远程程序会话中扫描。")
                    .foregroundStyle(SoleilTheme.secondaryText)
            } else {
                Text("扫描时以远程程序方式连接，完成后断开。这台电脑前的用户会被断开。")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            Text("需要允许任意远程程序和驱动器重定向。")
                .font(.callout)
                .foregroundStyle(SoleilTheme.secondaryText)
            HStack {
                Spacer()
                Button("开始扫描") { model.start() }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxHeight: .infinity, alignment: .top)
    }

    private func progress(_ title: String, detail: String) -> some View {
        VStack(spacing: 8) {
            ProgressView(title)
            Text(detail)
                .font(.callout)
                .foregroundStyle(SoleilTheme.secondaryText)
            Button("取消") { model.cancel() }
                .padding(.top, 4)
        }
    }

    private var results: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("搜索", text: $model.filter)
            if model.isBeingEdited {
                Label("这台设备的编辑窗口开着。关掉它之后再添加。", systemImage: "pencil")
                    .font(.callout)
                    .foregroundStyle(.orange)
            }
            List(model.apps) { app in
                StartAppRow(app: app, added: model.isAdded(app), problem: model.problem(for: app),
                            disabled: model.isBeingEdited) { model.add(app) }
            }
            HStack {
                Text("\(model.listing?.apps.count ?? 0) 个程序")
                if let note = model.notes.first {
                    Text("· 没有图标：\(note)")
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .help(note)
                }
                Spacer()
                Button("重新扫描") { model.start() }
                    .controlSize(.small)
            }
            .font(.caption)
            .foregroundStyle(SoleilTheme.secondaryText)
        }
    }

    private var footer: some View {
        HStack {
            if !model.isRunning {
                Button("导入程序清单…") {
                    importResult = nil
                    importing = true
                }
                    .disabled(!model.canImportApps)
            }
            if !model.isRunning && model.isTemporary {
                Text("先保存设备，再导入程序清单。")
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
            } else if let importResult {
                Text(importResult)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            Spacer()
            Button("完成") { dismiss() }
                .keyboardShortcut(model.phase == .finished ? .defaultAction : .cancelAction)
        }
    }
}

/// One Start menu program with "添加", "已添加" or why it cannot be added (scan and SSH lists).
struct StartAppRow: View {
    let app: StartApp
    let added: Bool
    let problem: String?
    var disabled = false
    let add: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            RemoteAppIcon(data: app.icon, size: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(app.name)
                Text(app.detail)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer()
            if added {
                Text("已添加").foregroundStyle(SoleilTheme.secondaryText)
            } else if let problem {
                Text(problem)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
            } else {
                Button("添加", action: add)
                    .disabled(disabled)
            }
        }
    }
}

/// A scanned program icon, or a placeholder.
struct RemoteAppIcon: View {
    let data: Data?
    let size: CGFloat

    var body: some View {
        if let image = data.flatMap(NSImage.init(data:)) {
            Image(nsImage: image)
                .resizable()
                .interpolation(.high)
                .frame(width: size, height: size)
        } else {
            Image(systemName: "app.dashed")
                .font(.system(size: size * 0.75))
                .foregroundStyle(SoleilTheme.secondaryText)
                .frame(width: size, height: size)
        }
    }
}

extension RemoteApp {
    /// The scanned icon at menu size (16 pt), nil for programs typed in by hand.
    var menuIcon: NSImage? {
        guard let icon, let image = NSImage(data: icon) else { return nil }
        image.size = NSSize(width: 16, height: 16)
        return image
    }
}
