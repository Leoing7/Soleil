import AppKit
import SoleilCore
import SwiftUI

/// A bar over a session window while its engine reconnects, so the still picture reads as a
/// reconnect, with a way to give up. A reconnect can take minutes and the bar floats, so it shows
/// only while that session or Soleil is the active app.
@MainActor
final class ReconnectNotice {
    private weak var coordinator: SessionCoordinator?
    private var panels: [UUID: ReconnectNoticePanel] = [:]
    private var activationObserver: NSObjectProtocol?

    init(coordinator: SessionCoordinator) {
        self.coordinator = coordinator
        activationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.refreshVisibility() }
        }
    }

    func update(_ status: SessionStatus?, for profileID: UUID) {
        guard let status, Self.showsNotice(for: status) else {
            panels.removeValue(forKey: profileID)?.orderOut(nil)
            return
        }
        let panel = panels[profileID] ?? Self.makePanel()
        panels[profileID] = panel
        panel.contentView = ReconnectNoticeHostingView(rootView: ReconnectNoticeView(title: status.title) { [weak self] in
            self?.coordinator?.disconnect(profileID)
        })
        let engine = coordinator?.metrics.snapshot(for: profileID)?.engineStats
        panel.setFrame(SessionNoticePlacement.frame(size: SoleilTheme.reconnectNoticeSize, engine: engine), display: true)
        refreshVisibility()
    }

    /// The engine still has its window and is getting the connection back.
    static func showsNotice(for status: SessionStatus) -> Bool {
        switch status {
        case .reconnecting, .tunnelReconnecting: return true
        default: return false
        }
    }

    private func refreshVisibility() {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let own = ProcessInfo.processInfo.processIdentifier
        for (profileID, panel) in panels {
            if let front, front == own || front == coordinator?.engineProcessID(for: profileID) {
                panel.orderFrontRegardless()
            } else {
                panel.orderOut(nil)
            }
        }
    }

    private static func makePanel() -> ReconnectNoticePanel {
        let panel = ReconnectNoticePanel(contentRect: NSRect(origin: .zero, size: SoleilTheme.reconnectNoticeSize),
                                         styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
                                         defer: false)
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        return panel
    }
}

private struct ReconnectNoticeView: View {
    let title: String
    let disconnect: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(title)
                .font(.callout.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 0)
            Button("断开", action: disconnect)
        }
        .padding(.horizontal, 14)
        .frame(width: SoleilTheme.reconnectNoticeSize.width, height: SoleilTheme.reconnectNoticeSize.height)
        .soleilGlass(in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
    }
}

/// The panel never takes the keyboard from the session, so its button must take the first click.
private final class ReconnectNoticeHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private final class ReconnectNoticePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
