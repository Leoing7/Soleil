import AppKit
import Foundation
import SoleilCore

/// What `soleil://` links and Shortcuts actions may do, on saved devices only.
@MainActor
final class DeviceLinks {
    /// Set at launch; App Intents run in this process and reach the app through it.
    static var shared: DeviceLinks?

    enum Permission: String, CaseIterable {
        case ask, allow, deny

        var title: String {
            switch self {
            case .ask: return "每次询问"
            case .allow: return "允许"
            case .deny: return "不允许"
            }
        }
    }

    enum Failure: Error, LocalizedError {
        case notFound(String)
        case ambiguous(String)
        case cannotWake(String)
        case noSSHServer(String)
        case notConnected(String)
        case noSSHHost(String)

        var errorDescription: String? {
            switch self {
            case .notFound(let name): return "没有名为“\(name)”的设备。链接只能控制已保存的设备。"
            case .ambiguous(let name): return "有多台设备叫“\(name)”，请改用设备的链接（含设备 ID）。"
            case .cannotWake(let name): return "“\(name)”没有设置网络唤醒，或正在连接中。"
            case .noSSHServer(let name): return "“\(name)”没有设置 SSH 服务器，不能打开文件窗口。"
            case .notConnected(let name): return "“\(name)”没有正在运行的会话。"
            case .noSSHHost(let name): return "~/.ssh/config 里没有名为“\(name)”的主机。"
            }
        }
    }

    static let permissionKey = "linkControlPermission"

    let library: DeviceListViewModel
    let coordinator: SessionCoordinator
    /// SSH tool links: opens a terminal or file window for a Host alias; false when there is no such host.
    var openSSH: ((SoleilLink.Action, String) -> Bool)?
    /// Allowed for this run after "允许" without "记住".
    private var allowedThisRun = false

    init(library: DeviceListViewModel, coordinator: SessionCoordinator) {
        self.library = library
        self.coordinator = coordinator
    }

    static var permission: Permission {
        UserDefaults.standard.string(forKey: permissionKey).flatMap(Permission.init(rawValue:)) ?? .ask
    }

    func profile(named device: String) throws(Failure) -> ConnectionProfile {
        switch SoleilLink.resolve(device, in: library.profiles.filter { !library.temporaryIDs.contains($0.id) }) {
        case .found(let profile): return profile
        case .notFound: throw .notFound(device)
        case .ambiguous: throw .ambiguous(device)
        }
    }

    func perform(_ action: SoleilLink.Action, on profile: ConnectionProfile) throws(Failure) {
        switch action {
        case .connect:
            coordinator.connect(profile.id)
        case .wake:
            guard coordinator.canWake(profile.id) else { throw .cannotWake(profile.name) }
            coordinator.wake(profile.id)
        case .files:
            guard profile.tunnel.isConfigured else { throw .noSSHServer(profile.name) }
            NSApp.activate()
            coordinator.openSessionFileWindow?(profile.id)
        case .disconnect:
            guard coordinator.status(of: profile.id) != nil else { throw .notConnected(profile.name) }
            coordinator.disconnect(profile.id)
        case .terminal, .sshFiles:
            break
        }
    }

    /// A `soleil://` URL from another app or a web page.
    func open(_ url: URL, from sender: NSRunningApplication?) {
        guard let link = SoleilLink.parse(url) else {
            show("无法处理这个链接", "Soleil 链接的格式是 soleil://connect/设备名称（也可以是 wake、files、disconnect），"
                 + "或 soleil://terminal/SSH 主机名（也可以是 ssh-files）。只能用已保存的设备和主机，不能带地址、用户名或密码。")
            return
        }
        let fromSelf = sender?.processIdentifier == ProcessInfo.processInfo.processIdentifier
        guard fromSelf || allowed(link, sender: sender) else { return }
        if link.action.isSSH {
            if openSSH?(link.action, link.device) != true {
                show("链接没有执行", Failure.noSSHHost(link.device).localizedDescription)
            }
            return
        }
        do throws(Failure) {
            try perform(link.action, on: try profile(named: link.device))
        } catch {
            show("链接没有执行", error.localizedDescription)
        }
    }

    private func allowed(_ link: SoleilLink, sender: NSRunningApplication?) -> Bool {
        switch Self.permission {
        case .allow: return true
        case .deny: return false
        case .ask: break
        }
        if allowedThisRun { return true }
        let alert = NSAlert()
        alert.messageText = "允许链接控制 Soleil？"
        let source = sender?.localizedName.map { "“\($0)”" } ?? "另一个应用或网页"
        alert.informativeText = "\(source)请求\(link.action.title)“\(link.device)”。"
        alert.addButton(withTitle: "允许")
        alert.addButton(withTitle: "不允许")
        alert.showsSuppressionButton = true
        alert.suppressionButton?.title = "记住我的选择"
        NSApp.activate()
        let allow = alert.runModal() == .alertFirstButtonReturn
        if alert.suppressionButton?.state == .on {
            UserDefaults.standard.set((allow ? Permission.allow : .deny).rawValue, forKey: Self.permissionKey)
        } else if allow {
            allowedThisRun = true
        }
        return allow
    }

    private func show(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        NSApp.activate()
        alert.runModal()
    }

    /// The app that sent the Apple event being handled (`keySenderPIDAttr`).
    static func currentEventSender() -> NSRunningApplication? {
        let senderPID: AEKeyword = 0x7370_6964 // 'spid'
        guard let pid = NSAppleEventManager.shared().currentAppleEvent?
            .attributeDescriptor(forKeyword: senderPID)?.int32Value, pid > 0 else { return nil }
        return NSRunningApplication(processIdentifier: pid)
    }
}

extension DeviceLinks {
    /// Spotlight and Siri suggestions follow the saved devices.
    func keepShortcutsCurrent() {
        withObservationTracking {
            _ = library.profiles.map(\.name)
        } onChange: { [weak self] in
            Task { @MainActor in
                SoleilShortcuts.updateAppShortcutParameters()
                self?.keepShortcutsCurrent()
            }
        }
        SoleilShortcuts.updateAppShortcutParameters()
    }
}
