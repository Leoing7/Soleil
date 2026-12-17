import AppKit
import Darwin
import OSLog

@MainActor
final class DockProxy: NSObject, NSApplicationDelegate {
    private let queue = DispatchQueue(label: "io.github.leoing7.soleil.dock-proxy")
    private let activationQueue = DispatchQueue(label: "io.github.leoing7.soleil.dock-proxy.activate", qos: .userInitiated)
    private let logger = Logger(subsystem: "io.github.leoing7.soleil", category: "DockProxy")
    private let isBackgroundLaunch = CommandLine.arguments.contains("--background")
    private var identity: DockProxyIdentity?
    private var programID: UUID?
    private var windows: [DockIPC.Window] = []
    private var enginePID: pid_t?
    private var heartbeat: Timer?
    private var lease = DockProxyLease(started: DockIPC.now)
    private var statusInFlight = false
    private var exitReason: DockIPC.ExitReason?
    private var lastActivation: UInt64 = 0
    private var pendingWindow: UInt32?
    private var requestedColdOpen = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let bundle = Bundle.main
        guard let id = bundle.bundleIdentifier, let device = bundle.object(forInfoDictionaryKey: "SoleilRemoteDevice") as? String,
              let profile = UUID(uuidString: device) else { finish(.authenticationFailed); return }
        let identity = DockProxyIdentity(profileID: profile, bundleID: id)
        guard identity.isValid else { finish(.authenticationFailed); return }
        self.identity = identity
        programID = (bundle.object(forInfoDictionaryKey: "SoleilRemoteProgram") as? String).flatMap(UUID.init(uuidString:))
        let rootMenu = NSMenu()
        let holder = NSMenuItem()
        let appMenu = NSMenu()
        let quit = appMenu.addItem(withTitle: "退出", action: #selector(userQuit), keyEquivalent: "q")
        quit.target = self
        holder.submenu = appMenu
        rootMenu.addItem(holder)
        NSApp.mainMenu = rootMenu

        let timer = Timer(timeInterval: 0.85, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
        RunLoop.main.add(timer, forMode: .common)
        heartbeat = timer
        refresh()
        if !isBackgroundLaunch && NSApp.isActive { activatePendingWindow() }
    }

    func applicationDidBecomeActive(_ notification: Notification) { activatePendingWindow() }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if NSApp.isActive { activatePendingWindow() }
        return false
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        guard !windows.isEmpty else { return nil }
        let menu = NSMenu()
        for window in windows {
            let title = window.title.isEmpty ? "远程窗口" : window.title
            let item = NSMenuItem(title: title, action: #selector(selectWindow(_:)), keyEquivalent: "")
            item.representedObject = NSNumber(value: window.id)
            item.target = self
            menu.addItem(item)
        }
        return menu
    }

    @objc private func selectWindow(_ sender: NSMenuItem) {
        pendingWindow = (sender.representedObject as? NSNumber)?.uint32Value
        if NSApp.isActive { activatePendingWindow() } else { NSApp.activate() }
    }

    private func activatePendingWindow() {
        guard let identity, NSApp.isActive else { return }
        let now = DockIPC.now
        let window = pendingWindow
        pendingWindow = nil
        if window == nil && now - lastActivation < 150_000_000 { return }
        lastActivation = now
        if let enginePID, let engine = NSRunningApplication(processIdentifier: enginePID),
           engine.bundleIdentifier == "io.github.leoing7.soleil.Session" {
            NSApp.yieldActivation(to: engine)
        }
        let request = DockIPC.Request(proxy: identity, action: window == nil ? .activate : .window,
                                      window: window, sentAt: now)
        activationQueue.async { [weak self] in
            let reply = DockIPC.request(request)
            Task { @MainActor in
                guard let self else { return }
                if reply?.reason == .versionTooOld || reply?.reason == .authenticationFailed {
                    self.finish(reply?.reason ?? .authenticationFailed)
                    return
                }
                guard reply == nil, window == nil, self.lease.lastReply == nil,
                      self.lastActivation == now, NSApp.isActive else { return }
                self.coldOpen(identity)
            }
        }
    }

    private func refresh() {
        guard let identity, !statusInFlight, exitReason == nil else { return }
        statusInFlight = true
        queue.async { [weak self] in
            let reply = DockIPC.request(.init(proxy: identity, action: .status))
            Task { @MainActor in
                guard let self else { return }
                self.statusInFlight = false
                if let reason = reply?.reason {
                    // A foreground pinned launch can reach the host before its first window.
                    if reason != .noWindows || self.isBackgroundLaunch || self.lease.lastReply != nil {
                        self.finish(reason)
                        return
                    }
                } else if let reply {
                    self.lease.receivedReply(at: DockIPC.now)
                    self.windows = reply.windows
                    self.enginePID = reply.enginePID
                    return
                }
                if self.lease.expired(at: DockIPC.now, awaitingColdLaunch: self.requestedColdOpen) {
                    self.finish(.connectionLost)
                }
            }
        }
    }

    @objc private func userQuit() { NSApp.terminate(nil) }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // The Dock sends Quit through NSApplication directly, bypassing our own menu item.
        guard exitReason == nil, let identity else { return .terminateNow }
        exitReason = .userQuit
        heartbeat?.invalidate()
        activationQueue.async { [weak self] in
            let reply = DockIPC.request(.init(proxy: identity, action: .exiting, reason: .userQuit),
                                        timeoutMicros: 250_000)
            Task { @MainActor in
                if let reason = reply?.reason { self?.exitReason = reason }
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    private func finish(_ reason: DockIPC.ExitReason) {
        guard exitReason == nil else { return }
        exitReason = reason
        heartbeat?.invalidate()
        NSApp.terminate(nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        let reason = exitReason ?? .userQuit
        logger.debug("Dock proxy PID \(getpid()) exited: \(reason.rawValue, privacy: .public)")
    }

    private func coldOpen(_ identity: DockProxyIdentity) {
        guard let programID, !requestedColdOpen else { return }
        requestedColdOpen = true
        lease.awaitingColdLaunch(at: DockIPC.now)
        guard let link = URL(string: "soleil://remoteapp/\(identity.profileID.uuidString)/\(programID.uuidString)")
        else { return }
        let storedHost = (Bundle.main.object(forInfoDictionaryKey: "SoleilHostBundlePath") as? String)
            .map { URL(fileURLWithPath: $0) }
        let host = storedHost.flatMap { Bundle(url: $0)?.bundleIdentifier == "io.github.leoing7.soleil" ? $0 : nil }
            ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: "io.github.leoing7.soleil")
        guard let host else { return }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        NSWorkspace.shared.open([link], withApplicationAt: host, configuration: configuration) { _, _ in }
    }
}

let application = NSApplication.shared
let delegate = DockProxy()
application.delegate = delegate
application.setActivationPolicy(.regular)
application.run()
