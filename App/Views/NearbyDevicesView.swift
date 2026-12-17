import SoleilCore
import SwiftUI

/// Devices found on the local network; "添加" opens a prefilled editor.
struct NearbyDevicesView: View {
    let discovery: NearbyDiscovery
    let profiles: [ConnectionProfile]
    let onAdd: (NearbyDevice) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
                .padding()
            Divider()
            if discovery.devices.isEmpty {
                ContentUnavailableView {
                    Label(discovery.isScanning ? "正在扫描本网段…" : "正在查找附近的设备…",
                          systemImage: "dot.radiowaves.left.and.right")
                }
                .frame(maxHeight: .infinity)
            } else {
                PagedList(discovery.devices) { device in
                    NearbyDeviceRow(device: device, isSaved: device.isSaved(in: profiles)) {
                        onAdd(device)
                        dismiss()
                    }
                }
            }
            Divider()
            footer
                .padding()
        }
        .frame(width: 620, height: 480)
        .onAppear(perform: discovery.start)
        .onDisappear(perform: discovery.reset)
    }

    private var header: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("发现附近的设备").font(.headline)
                if discovery.localNetworkDenied {
                    Text("没有本地网络权限")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.warning)
                } else if let progress = discovery.scanProgress {
                    ProgressView(value: Double(progress.done), total: Double(max(progress.total, 1))) {
                        Text("正在扫描本网段：\(progress.done) / \(progress.total)").font(.caption)
                    }
                    .frame(width: 260)
                } else if let summary = discovery.scanSummary {
                    Text(summary).font(.caption).foregroundStyle(SoleilTheme.secondaryText)
                }
            }
            Spacer()
            if discovery.isScanning {
                Button("停止扫描", action: discovery.cancelScan)
            } else {
                Button("扫描本网段", action: discovery.scan)
                    .help("查找同一子网中的设备")
                if discovery.localNetworkDenied {
                    Button("打开系统设置", action: LocalNetworkPrivacy.openSettings)
                }
            }
        }
    }

    private var footer: some View {
        HStack {
            Spacer()
            Button("完成") { dismiss() }
                .keyboardShortcut(.cancelAction)
        }
    }
}

struct NearbyDeviceRow: View {
    let device: NearbyDevice
    let isSaved: Bool
    let onAdd: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: DeviceIconCatalog.icon(for: device.iconID).symbol)
                .font(.title2)
                .foregroundStyle(SoleilTheme.iconForeground)
                .frame(width: SoleilTheme.iconSize, height: SoleilTheme.iconSize)
                .background(RoundedRectangle(cornerRadius: SoleilTheme.iconCornerRadius).fill(SoleilTheme.iconBackground))
            VStack(alignment: .leading, spacing: 2) {
                Text(device.name).font(SoleilTheme.cardTitle).lineLimit(1)
                Text(([device.localHost].compactMap { $0 } + device.addresses).joined(separator: " · "))
                    .font(SoleilTheme.cardDetail)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(details)
                    .font(SoleilTheme.cardDetail)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
            }
            Spacer()
            if isSaved {
                Text("已添加").font(.callout).foregroundStyle(SoleilTheme.secondaryText)
            } else {
                Button("添加", action: onAdd)
                    .disabled(device.localHost == nil && device.addresses.isEmpty)
            }
        }
        .padding(.vertical, 2)
    }

    private var details: String {
        var parts: [String] = []
        switch (device.modelTitle, device.system?.title) {
        case let (model?, system?) where model != system: parts.append("\(model)，\(system)")
        case let (model?, _): parts.append(model)
        case let (nil, system?): parts.append("可能是 \(system)")
        case (nil, nil): break
        }
        if !device.services.isEmpty { parts.append(device.sortedServices.map(\.title).joined(separator: "、")) }
        if let mac = device.mac { parts.append("MAC \(mac)") }
        return parts.isEmpty ? "未知设备" : parts.joined(separator: " · ")
    }
}

/// The toolbar's "添加设备": 手动添加, 发现附近的设备, 从 SSH 配置导入, 导入 .rdp 文件.
struct AddDeviceMenu: View {
    let onManual: () -> Void
    let onDiscover: () -> Void
    let onSSH: (SSHHostSuggestion) -> Void
    let onRDP: () -> Void
    @State private var suggestions: [SSHHostSuggestion]?

    var body: some View {
        HeaderSplitButton(title: "添加设备", action: onManual) {
            Button("手动添加…", action: onManual)
            Button("发现附近的设备…", action: onDiscover)
            Menu("从 SSH 配置导入") {
                SSHHostImportMenuItems(suggestions: suggestions ?? [], onPick: onSSH)
            }
            Button("导入 .rdp 文件…", action: onRDP)
        }
        .help("添加设备（⌘N）")
        .task {
            if suggestions == nil { suggestions = SSHHostImport().suggestions() }
        }
    }
}

extension SSHHostSuggestion {
    /// A new device whose SSH server comes from the SSH configuration; the remote
    /// desktop is assumed to be on the same machine. The tunnel stays off.
    var draftProfile: ConnectionProfile {
        var profile = ConnectionProfile(name: name, host: hostName,
                                        iconID: "server")
        profile.tunnel = options
        profile.tunnel.enabled = false
        return profile
    }
}
