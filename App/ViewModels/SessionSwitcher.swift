import AppKit
import SoleilCore
import SwiftUI

/// Activates RDP windows in the same order as the sidebar and shows the destination.
@MainActor
final class SessionSwitcher {
    private let coordinator: SessionCoordinator
    private var lastActiveID: UUID?
    private var observeFocus: Task<Void, Never>?
    private var hideNotice: Task<Void, Never>?
    private var panel: SessionSwitchPanel?

    init(coordinator: SessionCoordinator) {
        self.coordinator = coordinator
        let center = NSWorkspace.shared.notificationCenter
        observeFocus = Task { [weak self] in
            for await _ in center.notifications(named: NSWorkspace.didActivateApplicationNotification) {
                guard let self else { return }
                if let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
                   let id = self.coordinator.profileID(forEngineProcess: pid) {
                    self.lastActiveID = id
                }
            }
        }
    }

    deinit {
        observeFocus?.cancel()
        hideNotice?.cancel()
    }

    var profiles: [ConnectionProfile] { coordinator.sidebarSessionProfiles }

    var canCycle: Bool { profiles.contains { canActivate($0.id) } }

    func canActivate(_ profileID: UUID) -> Bool {
        coordinator.hasEstablishedEngine(for: profileID)
    }

    func handle(_ key: EngineHotkey, from activeID: UUID) {
        switch key {
        case .sessionNext: cycle(forward: true, from: activeID)
        case .sessionPrevious: cycle(forward: false, from: activeID)
        default:
            if let number = key.sessionNumber { activate(number: number) }
        }
    }

    func activate(number: Int) {
        let ordered = profiles
        guard number > 0, number <= ordered.count else { return }
        activate(ordered[number - 1], number: number)
    }

    func cycle(forward: Bool, from currentID: UUID? = nil) {
        let ordered = profiles
        guard !ordered.isEmpty else { return }
        let current = (currentID ?? lastActiveID).flatMap { id in ordered.firstIndex { $0.id == id } }
        let step = forward ? 1 : -1
        let start = current ?? (forward ? ordered.count - 1 : 0)
        for offset in 1...ordered.count {
            let index = (start + step * offset + ordered.count) % ordered.count
            if canActivate(ordered[index].id) {
                activate(ordered[index], number: index + 1)
                break
            }
        }
    }

    private func activate(_ profile: ConnectionProfile, number: Int) {
        guard canActivate(profile.id) else { return }
        lastActiveID = profile.id
        coordinator.bringToFront(profile.id)
        showNotice(profile, number: number)
    }

    private func showNotice(_ profile: ConnectionProfile, number: Int) {
        hideNotice?.cancel()
        panel?.orderOut(nil)
        let size = SoleilTheme.sessionSwitchNoticeSize
        let panel = SessionSwitchPanel(contentRect: NSRect(origin: .zero, size: size),
                                       styleMask: [.borderless, .nonactivatingPanel],
                                       backing: .buffered, defer: false)
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        panel.isReleasedWhenClosed = false
        panel.contentView = NSHostingView(rootView: SessionSwitchNotice(name: profile.name, number: number))
        if let screen = sessionScreen(for: profile.id) {
            let frame = screen.visibleFrame
            panel.setFrameOrigin(NSPoint(x: frame.midX - size.width / 2, y: frame.midY - size.height / 2))
        } else {
            panel.center()
        }
        self.panel = panel
        panel.orderFrontRegardless()
        hideNotice = Task { [weak self, weak panel] in
            do { try await Task.sleep(for: .milliseconds(800)) } catch { return }
            guard let self, let panel, self.panel === panel else { return }
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.15
                panel.animator().alphaValue = 0
            } completionHandler: {
                Task { @MainActor in panel.orderOut(nil) }
            }
        }
    }

    private func sessionScreen(for profileID: UUID) -> NSScreen? {
        if let stats = coordinator.metrics.snapshot(for: profileID)?.engineStats,
           let x = stats.winX, let y = stats.winY {
            let origin = CGPoint(x: x, y: y)
            if let match = NSScreen.screens.first(where: { screen in
                guard let display = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
                else { return false }
                return CGDisplayBounds(display.uint32Value).contains(origin)
            }) { return match }
        }
        let mouse = NSEvent.mouseLocation
        return NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main
    }
}

private final class SessionSwitchPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
