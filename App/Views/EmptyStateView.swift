import SoleilCore
import SwiftUI

struct EmptyStateView: View {
    let section: SidebarSection
    let search: String
    let onAdd: () -> Void
    /// AB / Y12: an empty device list shows what Bonjour finds nearby (no subnet scan).
    var nearby: NearbyDiscovery?
    var onAddNearby: (NearbyDevice) -> Void = { _ in }
    var onDiscover: () -> Void = {}
    /// A new device from the SSH configuration or an RDP file.
    var onImportSSH: ((SSHHostSuggestion) -> Void)?
    var onImportRDP: (() -> Void)?
    @State private var sshSuggestions: [SSHHostSuggestion]?

    var body: some View {
        Group {
            if !search.trimmingCharacters(in: .whitespaces).isEmpty {
                ContentUnavailableView.search(text: search)
            } else if section == .online {
                ContentUnavailableView("没有在线的设备", systemImage: "dot.radiowaves.left.and.right",
                                       description: Text("⌘R 刷新"))
            } else if section == .recent {
                ContentUnavailableView("还没有最近连接", systemImage: "clock",
                                       description: Text("连接过的设备会出现在这里。"))
            } else {
                VStack(spacing: 16) {
                    ContentUnavailableView {
                        Label("还没有设备", systemImage: "desktopcomputer")
                    } description: {
                        Text("添加 Mac 或 Windows 电脑")
                    } actions: {
                        HStack(spacing: 10) {
                            Button("添加设备", action: onAdd)
                                .buttonStyle(.borderedProminent)
                            if let onImportSSH {
                                Menu("从 SSH 配置导入") {
                                    SSHHostImportMenuItems(suggestions: sshSuggestions ?? [], onPick: onImportSSH)
                                }
                                .fixedSize()
                                .help("用选中的 SSH 主机新建设备")
                                .task {
                                    if sshSuggestions == nil { sshSuggestions = SSHHostImport().suggestions() }
                                }
                            }
                            if let onImportRDP { Button("导入 .rdp 文件…", action: onImportRDP) }
                        }
                        .controlSize(.large)
                        if nearby != nil {
                            Button("发现附近的设备…", action: onDiscover)
                                .buttonStyle(.link)
                        }
                    }
                    .frame(maxHeight: 260)
                    if let nearby, !nearby.devices.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("附近的设备").font(.headline)
                            ForEach(nearby.devices.prefix(6)) { device in
                                NearbyDeviceRow(device: device, isSaved: false) { onAddNearby(device) }
                            }
                        }
                        .frame(maxWidth: 560)
                    }
                }
                .onAppear { nearby?.start() }
                .onDisappear { nearby?.reset() }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

#if DEBUG
#Preview {
    EmptyStateView(section: .all, search: "", onAdd: {})
        .frame(width: 600, height: 400)
}
#endif
