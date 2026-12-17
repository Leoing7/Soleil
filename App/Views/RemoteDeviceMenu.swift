import SoleilCore
import SwiftUI

/// Remote management entries of a device menu (W, Z): "主机信息…", "电源 ›", "救援 ›".
struct RemoteMenuActions {
    var show: (UUID) -> Void = { _ in }
    var request: (UUID, RemoteHostRequest) -> Void = { _, _ in }
    var perform: (UUID, RemoteHostModel.Operation) -> Void = { _, _ in }
    var system: (UUID) -> RemoteSystem? = { _ in nil }
    var rescueApplies: (UUID) -> Bool = { _ in false }
    /// "在终端中打开 SSH".
    var openTerminal: (UUID) -> Void = { _ in }

    @MainActor
    static func using(_ hosts: RemoteHosts?, library: DeviceListViewModel) -> RemoteMenuActions {
        guard let hosts else { return RemoteMenuActions() }
        return RemoteMenuActions(
            show: { hosts.show($0) },
            request: { hosts.show($0, request: $1) },
            perform: { hosts.show($0, operation: $1) },
            system: { hosts.system(for: $0) },
            rescueApplies: { library.profile(id: $0).map(RDPServiceRescue.applies(to:)) ?? false },
            openTerminal: { hosts.openTerminal($0) })
    }
}

struct RemoteDeviceMenu: View {
    let id: UUID
    /// An SSH server is set for the connection.
    let isConfigured: Bool
    let actions: RemoteMenuActions

    var body: some View {
        if isConfigured {
            Button { actions.show(id) } label: { MenuLabel("主机信息…", "info.circle") }
            Button { actions.openTerminal(id) } label: { MenuLabel("在终端中打开 SSH", "terminal") }
            let system = actions.system(id)
            Menu {
                ForEach(RemotePowerAction.available(on: system)) { action in
                    Button(action.title + "…") { actions.request(id, .power(action)) }
                }
            } label: {
                MenuLabel("电源", "power.circle")
            }
            if actions.rescueApplies(id) {
                Menu {
                    Button("查看远程桌面服务状态") { actions.perform(id, .serviceStatus) }
                    Button("重启远程桌面服务…") { actions.request(id, .restartService) }
                    if system == nil || system == .macOS {
                        Button("用屏幕共享连接") { actions.perform(id, .screenSharing) }
                    }
                } label: {
                    MenuLabel("救援", "cross.case")
                }
            }
        }
    }
}

/// Open screen sharing tunnels in the sidebar's active sessions.
struct ScreenSharingTunnelRows: View {
    let hosts: RemoteHosts
    let library: DeviceListViewModel

    var body: some View {
        ForEach(hosts.screenSharingTunnels, id: \.profileID) { tunnel in
            let name = library.profile(id: tunnel.profileID)?.name ?? "远程设备"
            Button {
                hosts.show(tunnel.profileID, operation: .screenSharing)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "rectangle.on.rectangle")
                        .foregroundStyle(SoleilTheme.secondaryText)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(name).lineLimit(1)
                        Text("屏幕共享")
                            .font(.caption)
                            .foregroundStyle(SoleilTheme.secondaryText)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("打开 \(name) 的屏幕共享")
            .contextMenu {
                Button("打开屏幕共享") { hosts.show(tunnel.profileID, operation: .screenSharing) }
                Button("关闭屏幕共享连接") { hosts.model(for: tunnel.profileID).closeScreenSharing() }
            }
        }
    }
}

/// Z1 on the error page: SSH answers but the remote desktop service does not.
struct RemoteRescueFailureView: View {
    let failure: SessionFailure
    let profile: ConnectionProfile
    let hosts: RemoteHosts
    let onAction: () -> Void
    @State private var isDown = false

    /// Connect failures (131, 141, 147) and tunnels whose SSH server could not reach the RDP port.
    static func applies(to failure: SessionFailure, profile: ConnectionProfile) -> Bool {
        RDPServiceRescue.applies(to: profile)
            && ([131, 141, 147].contains(failure.error.code) || tunnelReachedNothing(failure))
    }

    private static func tunnelReachedNothing(_ failure: SessionFailure) -> Bool {
        failure.error.detail.contains("SSH 服务器连不上")
    }

    var body: some View {
        Group {
            if isDown {
                VStack(alignment: .leading, spacing: 8) {
                    Label("SSH 能连上，但远程桌面服务没有响应", systemImage: "wrench.and.screwdriver")
                        .font(.callout.bold())
                    HStack {
                        Button("查看服务状态") { act(operation: .serviceStatus) }
                        Button("重启远程桌面服务…") { act(request: .restartService) }
                        if hosts.system(for: profile.id) != .windows, hosts.system(for: profile.id) != .linux {
                            Button("用屏幕共享连接") { act(operation: .screenSharing) }
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(SoleilTheme.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .task(id: failure.id) {
            isDown = await hosts.remoteDesktopDown(for: profile, tunnelReachedNothing: Self.tunnelReachedNothing(failure))
        }
    }

    private func act(request: RemoteHostRequest? = nil, operation: RemoteHostModel.Operation? = nil) {
        onAction()
        hosts.show(profile.id, request: request, operation: operation)
    }
}
