import AppKit
import SoleilCore
import SwiftUI
import UserNotifications

/// System notifications for what finishes while the user is elsewhere. Nothing is posted
/// while Soleil is the active app: its windows already show it (the error page, the transfer
/// list, the device card). Each kind can be turned off in 设置 › 通用 › 通知.
@MainActor
final class AppNotifications {
    static let shared = AppNotifications()

    enum Kind: String, CaseIterable {
        case reconnectFailed, transfers, deviceAwake, restartReconnected, sshClipboard, hostOffline

        var title: String {
            switch self {
            case .reconnectFailed: "自动重连最终失败"
            case .transfers: "后台传输完成或失败"
            case .deviceAwake: "唤醒的设备已经上线"
            case .restartReconnected: "远程重启后重新连接"
            case .sshClipboard: "SSH 剪贴板无法同步"
            case .hostOffline: "监控的主机离线或恢复"
            }
        }

        var key: String { "notify." + rawValue }
    }

    private var requested = false
    private var notifiedTransfers = Set<UUID>()
    private var wakeWatches: [UUID: Task<Void, Never>] = [:]

    func isEnabled(_ kind: Kind) -> Bool {
        UserDefaults.standard.object(forKey: kind.key) as? Bool ?? true
    }

    /// `replacing` keeps one notification per device and kind.
    func post(_ kind: Kind, title: String, body: String, replacing: UUID? = nil) {
        guard isEnabled(kind), !NSApp.isActive else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.threadIdentifier = kind.rawValue
        let identifier = replacing.map { "\(kind.rawValue).\($0.uuidString)" } ?? UUID().uuidString
        Task {
            let center = UNUserNotificationCenter.current()
            if !requested {
                requested = true
                _ = try? await center.requestAuthorization(options: [.alert, .sound])
            }
            let status = await center.notificationSettings().authorizationStatus
            guard status == .authorized || status == .provisional else { return }
            try? await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
        }
    }

    /// The manual wake's status is independent of notification preferences.
    func watchWake(_ profile: ConnectionProfile, target: ReachabilityTarget,
                   probe: @escaping RouteResolver.TargetProbe,
                   finished: @escaping @MainActor () -> Void) {
        let id = profile.id
        let seconds = max(profile.wake.waitSeconds, 60)
        cancelWakeWatch(id)
        wakeWatches[id] = Task { [weak self] in
            if target.tcpEndpoint == nil {
                try? await Task.sleep(for: .seconds(8))
            } else if await WakeOnLAN.pollForReply(target, until: .now + .seconds(seconds), probe: probe) {
                self?.post(.deviceAwake, title: "“\(profile.name)”已经上线",
                           body: "唤醒成功，现在可以连接。", replacing: id)
            }
            guard !Task.isCancelled else { return }
            self?.wakeWatches[id] = nil
            finished()
        }
    }

    func cancelWakeWatch(_ id: UUID) {
        wakeWatches.removeValue(forKey: id)?.cancel()
    }

    /// One notification for the transfers that ended since the queue was last idle.
    func transfersSettled(device: String, ended: [(id: UUID, name: String, failed: Bool)]) {
        let fresh = ended.filter { notifiedTransfers.insert($0.id).inserted }
        guard !fresh.isEmpty else { return }
        let failed = fresh.filter(\.failed).count
        let done = fresh.count - failed
        let title: String
        if failed == 0 {
            title = fresh.count == 1 ? "“\(fresh[0].name)”传输完成" : "\(fresh.count) 个传输已完成"
        } else {
            title = fresh.count == 1 ? "“\(fresh[0].name)”传输失败" : "\(failed) 个传输失败"
        }
        var body = device.isEmpty ? "" : "\(device)："
        body += failed == 0 ? "全部完成。" : done > 0 ? "\(done) 个完成，\(failed) 个失败。" : "打开文件窗口查看原因。"
        post(.transfers, title: title, body: body)
    }
}

extension FileBrowserModel {
    /// Once nothing is queued, preparing or running, reports what ended.
    func notifyIfTransfersSettled() {
        let busy: [FileTransfer.State] = [.waiting, .preparing, .running]
        guard !transfers.contains(where: { busy.contains($0.state) }) else { return }
        let ended = transfers.compactMap { transfer -> (id: UUID, name: String, failed: Bool)? in
            switch transfer.state {
            case .finished: (transfer.id, transfer.name, false)
            case .failed: (transfer.id, transfer.name, true)
            default: nil
            }
        }
        AppNotifications.shared.transfersSettled(device: profile?.name ?? "", ended: ended)
    }
}

/// 设置 › 通用 › 通知.
struct NotificationSettingsSection: View {
    @AppStorage(AppNotifications.Kind.reconnectFailed.key) private var reconnectFailed = true
    @AppStorage(AppNotifications.Kind.transfers.key) private var transfers = true
    @AppStorage(AppNotifications.Kind.deviceAwake.key) private var deviceAwake = true
    @AppStorage(AppNotifications.Kind.restartReconnected.key) private var restartReconnected = true
    @State private var status: UNAuthorizationStatus?

    var body: some View {
        Section {
            Toggle(AppNotifications.Kind.reconnectFailed.title, isOn: $reconnectFailed)
            Toggle(AppNotifications.Kind.transfers.title, isOn: $transfers)
            Toggle(AppNotifications.Kind.deviceAwake.title, isOn: $deviceAwake)
            Toggle(AppNotifications.Kind.restartReconnected.title, isOn: $restartReconnected)
            switch status {
            case .denied:
                HStack {
                    Text("通知已在系统设置里关闭。")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.warning)
                    Spacer()
                    Button("打开系统设置", action: openNotificationSettings)
                        .controlSize(.small)
                }
            case .notDetermined:
                HStack {
                    Text("还没有允许 Soleil 发送通知。")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.secondaryText)
                    Spacer()
                    Button("允许通知…", action: requestPermission)
                        .controlSize(.small)
                }
            default:
                EmptyView()
            }
        } header: {
            Text("通知")
        }
        .task { await refreshStatus() }
    }

    private func refreshStatus() async {
        status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    private func requestPermission() {
        Task {
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
            await refreshStatus()
        }
    }

    private func openNotificationSettings() {
        let id = Bundle.main.bundleIdentifier ?? "io.github.leoing7.soleil"
        if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)") {
            NSWorkspace.shared.open(url)
        }
    }
}
