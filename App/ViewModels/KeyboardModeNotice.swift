import AppKit
import SoleilCore
import SwiftUI

@MainActor
final class KeyboardModeNotice {
    private var panel: KeyboardNoticePanel?
    private var dismissTask: Task<Void, Never>?

    func show(_ snapshot: SessionMetricsSnapshot) {
        guard snapshot.endedAt == nil, let keyboard = snapshot.keyboardMode else { return }
        dismissTask?.cancel()
        let frame = SessionNoticePlacement.frame(size: SoleilTheme.keyboardModeNoticeSize, engine: snapshot.engineStats)
        let window = panel ?? makePanel(frame: frame)
        window.contentView = NSHostingView(rootView: notice(for: keyboard))
        window.setFrame(frame, display: true)
        window.orderFrontRegardless()
        panel = window
        dismissTask = Task { [weak self] in
            do { try await Task.sleep(for: SoleilTheme.keyboardModeNoticeDuration) } catch { return }
            self?.panel?.orderOut(nil)
        }
    }

    private func makePanel(frame: NSRect) -> KeyboardNoticePanel {
        let window = KeyboardNoticePanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                                         backing: .buffered, defer: false)
        window.isFloatingPanel = true
        window.level = .floating
        window.hidesOnDeactivate = false
        window.backgroundColor = .clear
        window.isOpaque = false
        window.ignoresMouseEvents = true
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications, .ignoresCycle]
        return window
    }

    private func notice(for keyboard: SessionKeyboardMode) -> some View {
        Label(keyboard.notice, systemImage: keyboard.fallback == nil ? "keyboard" : "exclamationmark.triangle")
            .font(.callout.weight(.semibold))
            .multilineTextAlignment(.center)
            .frame(width: SoleilTheme.keyboardModeNoticeSize.width, height: SoleilTheme.keyboardModeNoticeSize.height)
            .soleilGlass(in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
    }
}

/// Notices over a session window: centred below its top edge, kept on its screen. Without a
/// reported window, at the top of the screen with the pointer.
enum SessionNoticePlacement {
    @MainActor
    static func frame(size: CGSize, engine: EngineStats?) -> NSRect {
        let offset = SoleilTheme.monitorSpacing
        let cursor = NSEvent.mouseLocation
        let screens = NSScreen.screens
        let pointerScreen = screens.first { $0.frame.contains(cursor) } ?? NSScreen.main
        var anchor = NSPoint(x: pointerScreen?.visibleFrame.midX ?? size.width / 2,
                             y: pointerScreen?.visibleFrame.maxY ?? size.height + offset)
        if let x = engine?.winX, let y = engine?.winY, let pixels = engine?.winW,
           let scale = engine?.scale, scale > 0, scale.isFinite, let primary = screens.first {
            anchor = NSPoint(x: CGFloat(x) + CGFloat(Double(pixels) / scale / 2),
                             y: primary.frame.maxY - CGFloat(y))
        }
        let probe = NSPoint(x: anchor.x, y: anchor.y - 1)
        let bounds = (screens.first { $0.frame.contains(probe) } ?? pointerScreen)?.visibleFrame
        let originX = anchor.x - size.width / 2
        let originY = anchor.y - offset - size.height
        guard let bounds else { return NSRect(origin: NSPoint(x: originX, y: originY), size: size) }
        return NSRect(x: max(bounds.minX, min(originX, bounds.maxX - size.width)),
                      y: max(bounds.minY, min(originY, bounds.maxY - size.height)),
                      width: size.width, height: size.height)
    }
}

private final class KeyboardNoticePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
