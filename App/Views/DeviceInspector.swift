import SoleilCore
import SwiftUI

/// The device list's inspector: the chosen device's state, address and actions, laid out like an SSH host's.
struct DeviceInspector: View {
    let profile: ConnectionProfile
    let status: SessionStatus?
    let activeRoute: Route?
    let launch: ConnectionProfile?
    let reachability: DeviceReachability?
    let connectedSince: Date?
    let actions: DeviceActions

    var body: some View {
        Form {
            Section {
                HStack(spacing: 12) {
                    MachineAvatar(device: profile)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(profile.name).font(.title3.weight(.semibold))
                        Text(DeviceAddress.text(profile, launch: launch))
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .textSelection(.enabled)
                        if let reachability, reachability.state != .connected {
                            DeviceReachabilityLabel(reachability: reachability)
                                .font(.caption)
                                .foregroundStyle(SoleilTheme.secondaryText)
                        }
                    }
                    Spacer()
                }
                ActionRow {
                    if let status {
                        Button { actions.connect(profile.id) } label: { Label("切换", systemImage: "macwindow") }
                            .buttonStyle(.borderedProminent)
                        Button { actions.disconnect(profile.id) } label: {
                            Label(status.hasConnected ? "断开" : "取消", systemImage: "xmark.circle")
                        }
                    } else {
                        Button { actions.connect(profile.id) } label: { Label("连接", systemImage: "play.fill") }
                            .buttonStyle(.borderedProminent)
                    }
                    if profile.tunnel.isConfigured {
                        Button { actions.browseFiles(profile.id) } label: { Label("文件", systemImage: "folder") }
                    }
                    if let alias = actions.sshAlias(profile.id) {
                        Button { actions.openTerminal(alias) } label: { Label("终端", systemImage: "terminal") }
                            .help("打开终端（\(alias)）")
                    }
                    Spacer()
                    Button { actions.edit(profile.id) } label: { Label("编辑…", systemImage: "pencil") }
                }
            }
            Section("连接") {
                LabeledContent("状态") { stateText }
                LabeledContent("地址") { CopyableValue(value: DeviceAddress.text(profile, launch: launch)) }
                LabeledContent("用户", value: profile.username.isEmpty ? "连接时输入" : profile.username)
                if let tag = DeviceAddress.routeTag(profile, activeRoute: activeRoute, launch: launch) {
                    LabeledContent("路线", value: tag)
                }
                if let alias = actions.sshAlias(profile.id) {
                    LabeledContent("SSH 主机") {
                        Button(alias) { actions.openTerminal(alias) }.buttonStyle(.link)
                    }
                }
                LabeledContent("上次连接") { LastConnectedLine(date: profile.lastConnectedAt, labeled: false) }
            }
            Section {
                ActionRow {
                    Button { actions.diagnose(profile.id) } label: { Label("诊断连接…", systemImage: "stethoscope") }
                        .help("诊断连接")
                    Button { actions.performanceMonitor(profile.id) } label: {
                        Label("性能监视器", systemImage: "gauge.with.dots.needle.33percent")
                    }
                    .help("性能监视器")
                    if actions.canWake(profile.id) {
                        Button { actions.wake(profile.id) } label: { Label("唤醒", systemImage: "power") }
                            .help("唤醒")
                    }
                    Spacer()
                }
            }
        }
        .formStyle(.grouped)
    }

    @ViewBuilder
    private var stateText: some View {
        if let status {
            StatusBadge(status: status, routeName: activeRoute?.name)
        } else if let reachability {
            Text(reachability.title).foregroundStyle(SoleilTheme.secondaryText)
        } else {
            Text("未连接").foregroundStyle(SoleilTheme.secondaryText)
        }
    }
}

/// A row of inspector buttons: with titles when they fit the inspector's width, else icons only
/// (each keeps its title as help and accessibility label).
struct ActionRow<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack { content }.labelStyle(.titleAndIcon)
            HStack { content }.labelStyle(.iconOnly)
        }
    }
}
