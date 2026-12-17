import AppKit
import SoleilCore
import SwiftUI

/// The menu bar sun. Devices (recent first, with their status dot), running sessions,
/// wake, quick connect. On by default; "在菜单栏显示" in settings turns it off.
@MainActor
final class MenuBarController: NSObject, NSMenuDelegate {
    static let visibleKey = "showMenuBarItem"
    static let deviceLimit = 15

    private let library: DeviceListViewModel
    private let coordinator: SessionCoordinator
    private let reachability: ReachabilityMonitor
    private let quickConnect: QuickConnectModel
    private let aiShares: AIShareController
    private var item: NSStatusItem?
    /// The SSH tunnels, switched on and off from the menu.
    var tunnels: SSHTunnelManager?
    private var defaultsObserver: NSObjectProtocol?

    init(library: DeviceListViewModel, coordinator: SessionCoordinator, reachability: ReachabilityMonitor,
         quickConnect: QuickConnectModel, aiShares: AIShareController) {
        self.aiShares = aiShares
        self.library = library
        self.coordinator = coordinator
        self.reachability = reachability
        self.quickConnect = quickConnect
    }

    static var isVisible: Bool { UserDefaults.standard.object(forKey: visibleKey) as? Bool ?? true }

    func start() {
        aiShares.onChange = { [weak self] in self?.updateSharingIcon() }
        update()
        defaultsObserver = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification,
                                                                  object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.update() }
        }
    }

    private func update() {
        if Self.isVisible, item == nil {
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
            let image = NSImage(systemSymbolName: "sun.max", accessibilityDescription: "Soleil")
            image?.isTemplate = true
            item.button?.image = image
            item.button?.toolTip = "Soleil"
            let menu = NSMenu()
            menu.delegate = self
            item.menu = menu
            self.item = item
            updateSharingIcon()
        } else if !Self.isVisible, let item {
            NSStatusBar.system.removeStatusItem(item)
            self.item = nil
        }
    }

    /// While a session is shared with AI the sun is filled, so sharing is never out of sight.
    private func updateSharingIcon() {
        guard let button = item?.button else { return }
        let sharing = !aiShares.activeShares.isEmpty || !(aiShares.sshAgent?.operatingAliases.isEmpty ?? true)
        let image = NSImage(systemSymbolName: sharing ? "sun.max.fill" : "sun.max",
                            accessibilityDescription: "Soleil")
        image?.isTemplate = true
        button.image = image
        button.toolTip = sharing ? "Soleil · 正在进行 Agent 分享" : "Soleil"
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        rebuild(menu)
    }

    private func rebuild(_ menu: NSMenu) {
        menu.removeAllItems()
        let profiles = library.profiles.sorted { lhs, rhs in
            let left = lhs.lastConnectedAt ?? .distantPast
            let right = rhs.lastConnectedAt ?? .distantPast
            if left != right { return left > right }
            return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
        }
        let shares = aiShares.activeShares
        if !shares.isEmpty {
            menu.addItem(.sectionHeader(title: "正在 Agent 分享"))
            for share in shares {
                if share.allowsControl {
                    let state = share.controller == nil ? "可操作" : (share.paused ? "已暂停" : "正在操作")
                    menu.addItem(action("停止 Agent 操作 \(share.name)（\(state)）",
                                        #selector(stopControl(_:)), share.profileID))
                }
                let entry = action("停止分享 \(share.name)", #selector(toggleShare(_:)),
                                   share.profileID)
                menu.addItem(entry)
            }
            if shares.count > 1 { menu.addItem(action("全部停止分享", #selector(stopAllShares), nil)) }
            menu.addItem(.separator())
        }
        let hosts = (aiShares.sshAgent?.operatingAliases ?? []).sorted()
        if !hosts.isEmpty {
            menu.addItem(.sectionHeader(title: "Agent 可操作的主机"))
            for alias in hosts {
                let entry = NSMenuItem(title: "停止 Agent 操作 \(alias)", action: #selector(stopHostAgent(_:)),
                                       keyEquivalent: "")
                entry.target = self
                entry.representedObject = alias
                menu.addItem(entry)
            }
            menu.addItem(.separator())
        }
        menu.addItem(.sectionHeader(title: "设备"))
        if profiles.isEmpty {
            let empty = NSMenuItem(title: "还没有设备", action: nil, keyEquivalent: "")
            empty.isEnabled = false
            menu.addItem(empty)
        }
        for profile in profiles.prefix(Self.deviceLimit) {
            let entry = action(profile.name, #selector(connect(_:)), profile.id)
            entry.image = dot(for: profile.id)
            entry.state = coordinator.status(of: profile.id)?.isEstablished == true ? .on : .off
            entry.toolTip = profile.routeDescription
            menu.addItem(entry)
        }
        if profiles.count > Self.deviceLimit {
            menu.addItem(action("全部 \(profiles.count) 台设备…", #selector(openMain), nil))
        }

        let active = coordinator.activeProfiles
        if !active.isEmpty {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: "会话"))
            for profile in active {
                let entry = NSMenuItem(title: profile.name, action: nil, keyEquivalent: "")
                let commands = NSMenu(title: profile.name)
                if let status = coordinator.inputStatusMenuItem(for: profile.id) {
                    commands.addItem(status)
                    commands.addItem(.separator())
                }
                commands.addItem(action("显示会话", #selector(connect(_:)), profile.id))
                if aiShares.isShared(profile.id) || aiShares.canShare(profile.id) {
                    let share = action("Agent 分享画面", #selector(toggleShare(_:)), profile.id)
                    share.state = aiShares.isShared(profile.id) ? .on : .off
                    commands.addItem(share)
                    let control = action("允许 Agent 操作此会话", #selector(toggleControl(_:)), profile.id)
                    control.state = aiShares.allowsControl(profile.id) ? .on : .off
                    commands.addItem(control)
                }
                if coordinator.canSaveFileSession(profile.id) {
                    commands.addItem(action("存为设备…", #selector(saveFileSession(_:)), profile.id))
                }
                commands.addItem(action("断开", #selector(disconnect(_:)), profile.id))
                entry.submenu = commands
                menu.addItem(entry)
            }
        }

        if let tunnels, !tunnels.tunnels.isEmpty {
            menu.addItem(.separator())
            let entry = NSMenuItem(title: "SSH 隧道", action: nil, keyEquivalent: "")
            let choices = NSMenu(title: "SSH 隧道")
            for tunnel in tunnels.tunnels.sorted(by: { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }) {
                let status = tunnels.status(tunnel.id)
                let title = status == .running || status == .stopped
                    ? tunnel.displayName : "\(tunnel.displayName)（\(status.title)）"
                let item = action(title, #selector(toggleTunnel(_:)), tunnel.id)
                item.state = status == .running ? .on : (status.isActive ? .mixed : .off)
                item.toolTip = "\(tunnel.kind.title) · \(tunnel.host) · \(tunnel.summary)"
                choices.addItem(item)
            }
            entry.submenu = choices
            menu.addItem(entry)
        }

        let wakeable = profiles.filter { $0.wake.validationIssues(requireMAC: true).isEmpty }
        if !wakeable.isEmpty {
            menu.addItem(.separator())
            let wake = NSMenuItem(title: "唤醒", action: nil, keyEquivalent: "")
            let choices = NSMenu(title: "唤醒")
            choices.autoenablesItems = false
            for profile in wakeable {
                let entry = action(profile.name, #selector(wake(_:)), profile.id)
                entry.isEnabled = coordinator.canWake(profile.id)
                choices.addItem(entry)
            }
            wake.submenu = choices
            menu.addItem(wake)
        }

        menu.addItem(.separator())
        menu.addItem(action("快速连接…", #selector(showQuickConnect), nil))
        menu.addItem(action("打开 Soleil", #selector(openMain), nil))
        menu.addItem(.separator())
        menu.addItem(action("退出 Soleil", #selector(quit), nil))
    }

    private func action(_ title: String, _ selector: Selector, _ id: UUID?) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: "")
        item.target = self
        item.representedObject = id?.uuidString
        return item
    }

    /// The device card's status dot, as a menu image.
    private func dot(for id: UUID) -> NSImage? {
        guard let status = reachability.latestStatus(for: id) else { return nil }
        let color: Color?
        if status.remoteDesktopNotResponding {
            color = SoleilTheme.warning
        } else {
            switch status.state {
            case .connected, .measured(.reachable, at: _): color = SoleilTheme.reachabilityOnline
            case .measured(.localNetworkDenied, at: _), .measured(.cancelled, at: _), .unchecked, .checking: color = nil
            case .measured: color = SoleilTheme.reachabilityOffline
            }
        }
        let size = NSSize(width: 10, height: 10)
        let image = NSImage(size: size, flipped: false) { rect in
            let circle = NSBezierPath(ovalIn: rect.insetBy(dx: 1.5, dy: 1.5))
            if let color {
                NSColor(color).setFill()
                circle.fill()
            } else {
                NSColor.secondaryLabelColor.setStroke()
                circle.lineWidth = 1
                circle.stroke()
            }
            return true
        }
        image.isTemplate = false
        return image
    }

    private func id(of item: NSMenuItem) -> UUID? {
        (item.representedObject as? String).flatMap(UUID.init(uuidString:))
    }

    @objc private func connect(_ item: NSMenuItem) {
        guard let id = id(of: item) else { return }
        coordinator.connect(id)
    }

    @objc private func saveFileSession(_ item: NSMenuItem) {
        if let id = id(of: item) { coordinator.saveFileSession(id) }
    }

    @objc private func toggleShare(_ item: NSMenuItem) {
        guard let id = id(of: item) else { return }
        aiShares.toggle(id)
    }

    @objc private func toggleControl(_ item: NSMenuItem) {
        guard let id = id(of: item) else { return }
        aiShares.toggleControl(id)
    }

    @objc private func stopControl(_ item: NSMenuItem) {
        guard let id = id(of: item) else { return }
        aiShares.stopControl(id)
    }

    @objc private func stopAllShares() {
        aiShares.revokeAll()
    }

    @objc private func stopHostAgent(_ item: NSMenuItem) {
        guard let alias = item.representedObject as? String else { return }
        aiShares.sshAgent?.stopAgents(alias)
        updateSharingIcon()
    }

    @objc private func disconnect(_ item: NSMenuItem) {
        guard let id = id(of: item) else { return }
        coordinator.disconnect(id)
    }

    @objc private func toggleTunnel(_ item: NSMenuItem) {
        guard let id = id(of: item) else { return }
        tunnels?.toggle(id)
    }

    @objc private func wake(_ item: NSMenuItem) {
        guard let id = id(of: item) else { return }
        coordinator.wake(id)
    }

    @objc private func openMain() {
        NSApp.activate()
        coordinator.openDeviceWindow?()
    }

    @objc private func showQuickConnect() {
        openMain()
        quickConnect.isPresented = true
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }
}

/// Settings for the menu bar sun.
struct MenuBarSettingsSection: View {
    @AppStorage(MenuBarController.visibleKey) private var isVisible = true

    var body: some View {
        Section("菜单栏") {
            Toggle("在菜单栏显示 Soleil", isOn: $isVisible)
                
        }
    }
}

/// ⌘K, from any Soleil window.
struct QuickConnectCommand: View {
    let quickConnect: QuickConnectModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Button("快速连接…") {
            openWindow(id: AppDelegate.mainWindowID)
            quickConnect.isPresented = true
        }
        .keyboardShortcut("k")
    }
}
