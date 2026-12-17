import AppKit
import SoleilCore
import SwiftUI

/// "扫描 Mac 上的程序" for one device (`MacAppScanModel`).
struct MacAppScanWindow: View {
    let profileID: UUID
    let scans: MacAppScans

    var body: some View {
        MacAppScanView(model: scans.model(for: profileID))
    }
}

struct MacAppScanView: View {
    @Bindable var model: MacAppScanModel
    @Environment(\.dismiss) private var dismiss

    private var deviceName: String { model.profile?.name ?? "Mac" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("“\(deviceName)”上的程序")
                .font(.title3.bold())
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            footer
        }
        .padding(20)
        .frame(minWidth: 480, idealWidth: 540, minHeight: 460, idealHeight: 620)
        .navigationTitle("扫描 Mac 程序")
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .idle:
            VStack(spacing: 10) {
                Button("开始扫描") { model.start() }
                    .keyboardShortcut(.defaultAction)
            }
        case .scanning:
            VStack(spacing: 8) {
                ProgressView("正在读取应用程序和图标…")
                Button("取消") { model.cancel() }
                    .padding(.top, 4)
            }
        case let .failed(title, detail, login):
            VStack(spacing: 10) {
                Label(title, systemImage: "exclamationmark.triangle")
                    .font(.headline)
                Text(detail)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
                HStack {
                    if login { Button("打开主机窗口") { model.openHostWindow() } }
                    Button("重试") { model.start() }
                }
            }
            .padding()
        case .finished:
            results
        }
    }

    private var results: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("搜索", text: $model.filter)
            if model.isBeingEdited {
                Label("这台设备的编辑窗口开着。关掉它之后再添加或移除。", systemImage: "pencil")
                    .font(.callout)
                    .foregroundStyle(.orange)
            }
            List(model.apps) { app in
                MacAppRow(app: app, added: model.isAdded(app), disabled: model.isBeingEdited,
                          add: { model.add(app) }, remove: { model.remove(app) })
            }
            HStack {
                Text("\(model.listing?.count ?? 0) 个程序 · 已添加 \(model.profile?.macApps.count ?? 0) 个")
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
            Spacer()
            Button("完成") { dismiss() }
                .keyboardShortcut(model.phase == .finished ? .defaultAction : .cancelAction)
        }
    }
}

struct MacAppRow: View {
    let app: MacApp
    let added: Bool
    var disabled = false
    let add: () -> Void
    let remove: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            RemoteAppIcon(data: app.icon, size: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(app.displayName)
                Text(app.bundleID)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer()
            if added {
                Button("移除", action: remove)
                    .disabled(disabled)
            } else {
                Button("添加", action: add)
                    .disabled(disabled)
            }
        }
    }
}

/// "打开 Mac 程序 ›" in a device menu: the saved programs, then "扫描 Mac 上的程序…".
struct MacAppMenu: View {
    let id: UUID
    /// An SSH server is set; Mac programs are opened and followed over SSH.
    let isConfigured: Bool
    let actions: DeviceActions

    var body: some View {
        if let apps = actions.macApps(id) {
            if isConfigured {
                Menu {
                    let anyIcon = apps.contains { $0.icon != nil }
                    ForEach(apps) { app in
                        Button { actions.openMacApp(id, app) } label: {
                            if let icon = app.menuIcon {
                                Label { Text(app.displayName) } icon: { Image(nsImage: icon) }
                                    .labelStyle(.titleAndIcon)
                            } else if anyIcon {
                                Label(app.displayName, systemImage: "app.dashed")
                                    .labelStyle(.titleAndIcon)
                            } else {
                                Text(app.displayName)
                            }
                        }
                    }
                    if !apps.isEmpty { Divider() }
                    Button(apps.isEmpty ? "扫描 Mac 上的程序…" : "添加或移除程序…") { actions.scanMacApps(id) }
                } label: {
                    MenuLabel("打开 Mac 程序", "macwindow.on.rectangle")
                }
            }
        }
    }
}

extension MacApp {
    /// The scanned icon at menu size (16 pt).
    var menuIcon: NSImage? {
        guard let icon, let image = NSImage(data: icon) else { return nil }
        image.size = NSSize(width: 16, height: 16)
        return image
    }
}
