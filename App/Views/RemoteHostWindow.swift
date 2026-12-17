import AppKit
import SoleilCore
import SwiftUI

/// W/Z: the device's host window (host info, power, rescue), one per connection.
struct RemoteHostWindow: View {
    let profileID: UUID
    let hosts: RemoteHosts
    let library: DeviceListViewModel
    let coordinator: SessionCoordinator
    let fileBrowsers: FileBrowsers
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        if let profile = library.profile(id: profileID) {
            RemoteHostView(model: hosts.model(for: profileID), profile: profile,
                           sessionActive: coordinator.status(of: profileID) != nil,
                           transferCount: fileBrowsers.activeTransferCount(for: profileID),
                           onEditConnection: {
                               openWindow(id: AppDelegate.mainWindowID)
                               coordinator.edit(profileID)
                           },
                           onChangeIcon: { icon in
                               guard var current = library.profile(id: profileID) else { return }
                               current.iconID = icon
                               library.update(current)
                           })
        } else {
            ContentUnavailableView("连接配置已删除", systemImage: "trash",
                                   description: Text("这条连接已经不存在了。"))
                .frame(minWidth: 420, minHeight: 300)
        }
    }
}

struct RemoteHostView: View {
    @Bindable var model: RemoteHostModel
    let profile: ConnectionProfile
    let sessionActive: Bool
    let transferCount: Int
    let onEditConnection: () -> Void
    let onChangeIcon: (String) -> Void

    @AppStorage("RemoteIconSuggestionsDeclined") private var declinedIcons = ""

    var body: some View {
        VStack(spacing: 0) {
            if let activity = model.activity {
                RemoteActivityBar(activity: activity, onCancel: model.cancelActivity)
                Divider()
            }
            if let notice = model.notice {
                RemoteNoticeBanner(notice: notice,
                                   onEnableScreenSharing: { model.perform(.enableScreenSharing) },
                                   onClose: { model.notice = nil })
                Divider()
            }
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: 520, minHeight: 480)
        .navigationTitle("\(profile.name) — 主机")
        .navigationSubtitle(subtitle)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { model.perform(.refresh) } label: {
                    Label("刷新", systemImage: "arrow.clockwise")
                }
                .disabled(!profile.tunnel.isConfigured || model.isRefreshing)
                .keyboardShortcut("r")
                .help("重新读取主机信息")
            }
        }
        .onAppear { model.isWindowOpen = true }
        .onDisappear { model.isWindowOpen = false }
        .sheet(item: $model.pendingRequest) { request in
            RemoteActionConfirmation(request: request, profile: profile, system: model.system,
                                     sessionActive: sessionActive, transferCount: transferCount,
                                     otherUsers: model.info?.otherUsers(than: profile.tunnel.serverUsername) ?? [],
                                     reconnect: $model.reconnectAfterRestart,
                                     onConfirm: { confirm(request) },
                                     onCancel: { model.pendingRequest = nil })
        }
    }

    private var subtitle: String {
        if !profile.tunnel.isConfigured { return "没有设置 SSH 服务器" }
        if model.isRefreshing { return "正在读取…" }
        if model.isOffline, let info = model.info {
            return "离线，信息来自 \(Self.relative(info.fetchedAt))"
        }
        if model.isOffline { return "离线" }
        if let info = model.info { return "更新于 \(info.fetchedAt.formatted(date: .omitted, time: .shortened))" }
        return profile.tunnel.summary
    }

    private func confirm(_ request: RemoteHostRequest) {
        model.pendingRequest = nil
        switch request {
        case .power(let action):
            model.perform(.power(action, reconnect: action == .restart && model.reconnectAfterRestart))
        case .restartService:
            model.perform(.restartService)
        }
    }

    @ViewBuilder
    private var content: some View {
        if !profile.tunnel.isConfigured {
            ContentUnavailableView {
                Label("没有设置 SSH 服务器", systemImage: "server.rack")
            } description: {
                Text("在“编辑连接”的“SSH 与运维”中添加服务器。")
            } actions: {
                Button("编辑连接…", action: onEditConnection)
            }
        } else if case let .needsPassword(message) = model.login {
            VStack(spacing: 8) {
                SSHLoginForm(summary: profile.tunnel.summary, message: message, remember: model.passwordIsOneTime ? nil : $model.rememberPassword,
                             onSubmit: model.submitPassword,
                             offersSavedPassword: model.savedPasswordLocked,
                             onUseSaved: { model.retrySavedPassword() })
                Button("取消", action: model.cancelLogin)
                    .buttonStyle(.link)
            }
        } else if model.showsRequestedStartApps {
            StartAppsPicker(model: model) { model.showsRequestedStartApps = false }
        } else {
            Form {
                infoSection
                powerSection
                if RDPServiceRescue.applies(to: profile) { rescueSection }
                if let target = model.tuningTarget { ServerTuningSection(model: model, target: target) }
                if model.remoteAppsApply { RemoteAppHostSection(model: model) }
            }
            .formStyle(.grouped)
            .scrollContentBackground(.hidden)
            .background(SoleilTheme.canvasBackground)
        }
    }

    // MARK: Info

    @ViewBuilder
    private var infoSection: some View {
        Section {
            if let info = model.info {
                if model.isOffline {
                    Label("离线，下面是 \(Self.relative(info.fetchedAt))获取的信息", systemImage: "wifi.slash")
                        .foregroundStyle(SoleilTheme.warning)
                }
                LabeledContent("系统", value: info.systemDescription)
                if let name = info.computerName ?? info.hostname { LabeledContent("电脑名称", value: name) }
                if let model = info.modelName ?? info.model { LabeledContent("型号", value: model) }
                if let uptime = info.uptime {
                    LabeledContent("运行时长") {
                        Text(Self.duration(uptime))
                        if let boot = info.bootTime {
                            Text("上次启动 \(boot.formatted(date: .abbreviated, time: .shortened))")
                                .font(.caption)
                                .foregroundStyle(SoleilTheme.secondaryText)
                        }
                    }
                }
                if let cpu = Self.cpuText(info) { LabeledContent("处理器", value: cpu) }
                if let total = info.memoryTotal {
                    LabeledContent("内存", value: info.memoryUsed.map {
                        "已用 \(Self.bytes($0, memory: true)) / \(Self.bytes(total, memory: true))"
                    } ?? Self.bytes(total, memory: true))
                }
                if let free = info.diskFree {
                    LabeledContent("系统盘", value: info.diskTotal.map { "剩余 \(Self.bytes(free)) / \(Self.bytes($0))" }
                                   ?? "剩余 \(Self.bytes(free))")
                }
                if let battery = info.batteryPercent {
                    LabeledContent("电池", value: ["\(battery)%", info.batteryState].compactMap { $0 }.joined(separator: " · "))
                }
                LabeledContent("已登录用户") {
                    if info.users.isEmpty {
                        Text("没有")
                    } else {
                        ForEach(Array(Set(info.users)).sorted { ($0.name, $0.session) < ($1.name, $1.session) },
                                id: \.self) { user in
                            Text("\(user.name)（\(user.session)）")
                        }
                    }
                }
                if let admin = info.isAdministrator {
                    LabeledContent("SSH 账户", value: admin ? "管理员" : "普通用户")
                }
                iconSuggestion(for: info)
            } else if model.isRefreshing || model.login == .connecting {
                HStack {
                    ProgressView().controlSize(.small)
                    Text(model.login == .connecting ? "正在登录 \(profile.tunnel.summary)…" : "正在读取主机信息…")
                }
            } else if model.isOffline {
                Label("连不上 \(profile.tunnel.summary)，也没有之前获取的信息。", systemImage: "wifi.slash")
                    .foregroundStyle(SoleilTheme.warning)
            } else if case let .failed(title, detail) = model.login {
                Label(title, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(SoleilTheme.warning)
                Text(detail).font(.callout).foregroundStyle(SoleilTheme.secondaryText)
            } else {
                Text("还没有读取主机信息。").foregroundStyle(SoleilTheme.secondaryText)
            }
            if let error = model.refreshError {
                Text(error).font(.callout).foregroundStyle(SoleilTheme.warning)
            }
        } header: {
            Text("主机信息")
        }
    }

    @ViewBuilder
    private func iconSuggestion(for info: HostInfo) -> some View {
        let suggested = info.system.suggestedIconID(modelName: info.modelName)
        let key = "\(profile.id.uuidString):\(suggested)"
        if suggested != profile.iconID, !declinedIcons.split(separator: ";").contains(Substring(key)) {
            let icon = DeviceIconCatalog.icon(for: suggested)
            HStack {
                Label("建议把设备图标改为“\(icon.title)”", systemImage: icon.symbol)
                Spacer()
                Button("不用") { declinedIcons += key + ";" }
                Button("更改") { onChangeIcon(suggested) }
            }
        }
    }

    // MARK: Power

    private var powerSection: some View {
        Section {
            HStack {
                ForEach(RemotePowerAction.available(on: model.system)) { action in
                    Button(action.title + "…") { model.pendingRequest = .power(action) }
                        .disabled(model.isBusy)
                }
            }
        } header: {
            Text("电源")
        }
    }

    // MARK: Rescue

    private var rescueSection: some View {
        Section {
            HStack {
                Button("查看服务状态") { model.perform(.serviceStatus) }
                Button("重启远程桌面服务…") { model.pendingRequest = .restartService }
                if model.system == .macOS || model.system == nil {
                    Button("用屏幕共享连接") { model.perform(.screenSharing) }
                }
            }
            .disabled(model.isBusy)
            if let status = model.serviceStatus {
                serviceStatusRows(status)
            }
            if model.screenSharingPort != nil {
                HStack {
                    Label("屏幕共享已就绪", systemImage: "rectangle.on.rectangle")
                    Spacer()
                    Button("打开") { model.perform(.screenSharing) }
                    Button("关闭", action: model.closeScreenSharing)
                }
            }
            LabeledContent("重启方式") {
                Text(profile.remote.serviceRestart.method.title)
                Button("修改…", action: onEditConnection).buttonStyle(.link)
            }
        } header: {
            Text("远程桌面服务")
        }
    }

    @ViewBuilder
    private func serviceStatusRows(_ status: RDPServiceRescue.Status) -> some View {
        LabeledContent(RDPServiceRescue.portLabel(profile.port)) {
            Label(status.listening ? "正在监听" : "没有监听",
                  systemImage: status.listening ? "checkmark.circle.fill" : "xmark.circle.fill")
                .foregroundStyle(status.listening ? SoleilTheme.reachabilityOnline : SoleilTheme.danger)
        }
        if let service = status.service { LabeledContent("服务", value: service) }
        if status.processes.isEmpty {
            LabeledContent("进程", value: "没有运行")
        }
        ForEach(status.processes, id: \.pid) { process in
            LabeledContent(process.label) {
                Text((process.executable as NSString).lastPathComponent)
                if let uptime = process.uptime {
                    Text("已运行 \(Self.duration(uptime))").font(.caption).foregroundStyle(SoleilTheme.secondaryText)
                }
            }
        }
        if let label = status.launchAgentLabel { LabeledContent("LaunchAgent", value: label) }
        if let at = model.serviceStatusAt {
            Text("检查于 \(at.formatted(date: .omitted, time: .standard))")
                .font(.caption)
                .foregroundStyle(SoleilTheme.secondaryText)
        }
    }

    // MARK: Formatting

    static func relative(_ date: Date) -> String {
        let minutes = max(0, Int(Date().timeIntervalSince(date) / 60))
        if minutes < 1 { return "刚才" }
        if minutes < 60 { return "\(minutes) 分钟前" }
        if minutes < 24 * 60 { return "\(minutes / 60) 小时前" }
        return date.formatted(date: .abbreviated, time: .shortened)
    }

    static func duration(_ seconds: TimeInterval) -> String {
        let total = Int(seconds)
        let days = total / 86_400
        let hours = total % 86_400 / 3600
        let minutes = total % 3600 / 60
        if days > 0 { return "\(days) 天 \(hours) 小时" }
        if hours > 0 { return "\(hours) 小时 \(minutes) 分钟" }
        return "\(max(minutes, 0)) 分钟"
    }

    static func bytes(_ value: Int64, memory: Bool = false) -> String {
        ByteCountFormatter.string(fromByteCount: value, countStyle: memory ? .memory : .file)
    }

    static func cpuText(_ info: HostInfo) -> String? {
        var parts: [String] = []
        if let count = info.cpuCount { parts.append("\(count) 核") }
        if !info.loadAverage.isEmpty {
            parts.append("负载 " + info.loadAverage.map { String(format: "%.2f", $0) }.joined(separator: " "))
        }
        if let percent = info.cpuPercent { parts.append("使用率 \(Int(percent))%") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

// MARK: - Confirmation

struct RemoteActionConfirmation: View {
    let request: RemoteHostRequest
    let profile: ConnectionProfile
    let system: RemoteSystem?
    let sessionActive: Bool
    let transferCount: Int
    let otherUsers: [HostInfo.User]
    @Binding var reconnect: Bool
    let onConfirm: () -> Void
    let onCancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(question)
                .font(.headline)
            ForEach(warnings, id: \.self) { warning in
                Label(warning, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(SoleilTheme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !otherUsers.isEmpty {
                Label("远程还有其他用户登录：" + otherUsers.map { "\($0.name)（\($0.session)）" }.joined(separator: "、"),
                      systemImage: "person.2")
                    .foregroundStyle(SoleilTheme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if request == .power(.restart) {
                Toggle("重启完成后自动重新连接", isOn: $reconnect)
                    .toggleStyle(.checkbox)
                    .help("设备重新上线后自动连接，最多等 10 分钟")
            }
            HStack {
                Spacer()
                Button("取消", action: onCancel)
                    .keyboardShortcut(.cancelAction)
                Button(confirmTitle, role: .destructive, action: onConfirm)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 420)
    }

    private var question: AttributedString {
        var name = AttributedString(profile.name)
        name.font = .headline.bold()
        let (before, after): (String, String) = switch request {
        case .power(.displaySleep): ("关闭 ", " 的显示器？")
        case .power(.sleep): ("让 ", " 睡眠？")
        case .power(.restart): ("重启 ", "？")
        case .power(.shutdown): ("关闭 ", "？")
        case .restartService: ("重启 ", " 的远程桌面服务？")
        }
        return AttributedString(before) + name + AttributedString(after)
    }

    private var confirmTitle: String {
        switch request {
        case .power(let action): return action.title
        case .restartService: return "重启服务"
        }
    }

    private var warnings: [String] {
        var lines: [String] = []
        let disconnects = switch request {
        case .power(let action): action.disconnects
        case .restartService: true
        }
        if disconnects {
            var parts: [String] = []
            if sessionActive { parts.append("断开会话") }
            if transferCount > 0 { parts.append("中断 \(transferCount) 个传输") }
            if !parts.isEmpty { lines.append("会" + parts.joined(separator: "、") + "。") }
        }
        if request == .restartService {
            switch system {
            case .windows: lines.append("会断开这台电脑上所有远程桌面会话。")
            case .macOS: lines.append("会重启远程桌面服务 App，远程桌面会话会断开。")
            default: break
            }
        }
        if request == .power(.shutdown) {
            lines.append("关机后需要在现场开机或网络唤醒。")
        }
        return lines
    }
}

// MARK: - Banners

struct RemoteActivityBar: View {
    let activity: RemoteHostModel.Activity
    let onCancel: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(activity.text)
            if case let .waiting(_, until) = activity, until > Date() {
                Text(timerInterval: Date()...until, countsDown: true)
                    .monospacedDigit()
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            Spacer()
            Button("取消", action: onCancel)
        }
        .font(.callout)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }
}

struct RemoteNoticeBanner: View {
    let notice: RemoteHostModel.Notice
    let onEnableScreenSharing: () -> Void
    let onClose: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: notice.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(notice.isError ? SoleilTheme.warning : SoleilTheme.reachabilityOnline)
            VStack(alignment: .leading, spacing: 4) {
                Text(notice.title).bold()
                if !notice.detail.isEmpty {
                    Text(notice.detail)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                if let example = notice.example {
                    Button("拷贝授权配置") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(example, forType: .string)
                    }
                    .buttonStyle(.link)
                    .help("供远程电脑的管理员配置授权")
                }
                if notice.offersEnablingScreenSharing {
                    Button("打开屏幕共享", action: onEnableScreenSharing)
                }
            }
            Spacer()
            Button(action: onClose) { Image(systemName: "xmark") }
                .buttonStyle(.borderless)
                .help("关闭")
        }
        .font(.callout)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background((notice.isError ? SoleilTheme.warning : SoleilTheme.reachabilityOnline).opacity(0.12))
    }
}
