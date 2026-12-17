import AppKit
import SoleilCore
import SwiftUI

/// Where a session's desktop window is on screen, in Cocoa coordinates (content area only).
/// The window server knows the engine's windows without any permission (bounds, not titles).
enum SessionWindowFrame {
    @MainActor
    static func content(pid: pid_t, engine: EngineStats?) -> NSRect? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        var best: CGRect?
        for info in list {
            guard (info[kCGWindowOwnerPID as String] as? pid_t) == pid,
                  (info[kCGWindowLayer as String] as? Int) == 0,
                  let raw = info[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
            let rect = CGRect(x: raw["X"] ?? 0, y: raw["Y"] ?? 0, width: raw["Width"] ?? 0, height: raw["Height"] ?? 0)
            guard rect.width > 200, rect.height > 150 else { continue }
            if best == nil || rect.width * rect.height > best!.width * best!.height { best = rect }
        }
        guard var rect = best, let primary = NSScreen.screens.first else { return nil }
        // Drop the title bar: the engine reports its client area in pixels.
        if let height = engine?.winH, let scale = engine?.scale, scale > 0 {
            let content = CGFloat(Double(height) / scale)
            if content < rect.height, rect.height - content < 60 {
                rect.origin.y += rect.height - content
                rect.size.height = content
            }
        }
        return NSRect(x: rect.minX, y: primary.frame.maxY - rect.maxY, width: rect.width, height: rect.height)
    }
}

/// Clicks reach SwiftUI buttons in a panel that never takes the focus from the session.
private final class FirstMouseHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    static func make(clickThrough: Bool, level: NSWindow.Level = .floating) -> OverlayPanel {
        let panel = OverlayPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                 backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.level = level
        panel.hidesOnDeactivate = false
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.ignoresMouseEvents = clickThrough
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications, .ignoresCycle]
        return panel
    }
}

/// While AI operates a session: a magenta border around its window, a bar at the top (who,
/// 暂停/继续, 停止 ⌃⌥⌘.), a ripple wherever it clicks, scrolls or drags, and a caption for keys
/// and typing. Follows the window every half second.
@MainActor
final class AIControlOverlay {
    @MainActor
    private struct Marks {
        let border: OverlayPanel
        let bar: OverlayPanel
        var caption: String?
        var captionUntil = Date.distantPast

        init() {
            border = OverlayPanel.make(clickThrough: true)
            bar = OverlayPanel.make(clickThrough: false, level: .statusBar)
        }
    }

    private unowned let controller: AIShareController
    private var marks: [UUID: Marks] = [:]
    private var timer: Timer?
    private var ripples: [OverlayPanel] = []

    init(controller: AIShareController) {
        self.controller = controller
    }

    /// Sessions shown: AI may operate them and a client was approved.
    private var shown: [AIShare] {
        controller.activeShares.filter { $0.allowsControl && $0.controller != nil }
    }

    func refresh() {
        let visible = shown
        for id in marks.keys where !visible.contains(where: { $0.profileID == id }) {
            marks[id]?.border.orderOut(nil)
            marks[id]?.bar.orderOut(nil)
            marks[id] = nil
        }
        for share in visible { place(share) }
        if visible.isEmpty {
            timer?.invalidate()
            timer = nil
        } else if timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.refresh() }
            }
        }
    }

    private func frame(_ profileID: UUID) -> NSRect? {
        guard let pid = controller.enginePID(profileID) else { return nil }
        return SessionWindowFrame.content(pid: pid, engine: controller.engineStats(profileID))
    }

    private func place(_ share: AIShare) {
        var mark = marks[share.profileID] ?? Marks()
        guard let window = frame(share.profileID) else {
            mark.border.orderOut(nil)
            mark.bar.orderOut(nil)
            marks[share.profileID] = mark
            return
        }
        let paused = share.paused
        let inset = SoleilTheme.aiControlBorderWidth / 2
        mark.border.contentView = NSHostingView(rootView:
            RoundedRectangle(cornerRadius: 6)
                .strokeBorder(SoleilTheme.aiControlColor.opacity(paused ? 0.45 : 0.95),
                              style: StrokeStyle(lineWidth: SoleilTheme.aiControlBorderWidth, dash: paused ? [10, 6] : []))
                .padding(-inset)
                .allowsHitTesting(false))
        mark.border.setFrame(window, display: true)
        mark.border.orderFrontRegardless()

        let size = SoleilTheme.aiControlBarSize
        let barFrame = NSRect(x: window.midX - size.width / 2, y: window.maxY - size.height - 8,
                              width: size.width, height: size.height)
        let caption = mark.captionUntil > Date() ? mark.caption : nil
        let profileID = share.profileID
        let bar = AIControlBar(client: share.controllerName ?? "Agent", paused: paused, caption: caption,
                               onPause: { [weak controller] in
                                   guard let controller else { return }
                                   if paused { controller.resume(profileID) } else { controller.pause(profileID, byUserInput: false) }
                               },
                               onStop: { [weak controller] in controller?.stopControl(profileID) })
        if let host = mark.bar.contentView as? FirstMouseHostingView<AIControlBar> {
            host.rootView = bar
        } else {
            mark.bar.contentView = FirstMouseHostingView(rootView: bar)
        }
        mark.bar.setFrame(barFrame, display: true)
        mark.bar.orderFrontRegardless()
        marks[share.profileID] = mark
    }

    /// Marks one action: a ripple at the remote point(s), or a caption for keys and text.
    func showAction(_ request: AIControlTools.Request, remote: [AIControlTools.Point], profileID: UUID) {
        switch request {
        case let .type(_, text):
            caption("⌨ 输入 \(text.count) 个字符", profileID)
        case let .keys(_, keys, repeatCount):
            caption("⌨ " + keys.map { $0.count == 1 ? $0.uppercased() : $0.capitalized }.joined(separator: "+")
                    + (repeatCount > 1 ? " ×\(repeatCount)" : ""), profileID)
        case let .click(_, _, button, clicks, _):
            caption(clicks > 1 ? "双击" : (button == .right ? "右键点击" : "点击"), profileID)
            ripple(remote, profileID)
        case .drag:
            caption("拖动", profileID)
            ripple(remote, profileID)
        case .scroll:
            caption("滚动", profileID)
            ripple(remote, profileID)
        case .move:
            ripple(remote, profileID)
        }
    }

    private func caption(_ text: String, _ profileID: UUID) {
        guard var mark = marks[profileID] else { return }
        mark.caption = text
        mark.captionUntil = Date().addingTimeInterval(2)
        marks[profileID] = mark
        if let share = controller.share(of: profileID) { place(share) }
    }

    private func ripple(_ points: [AIControlTools.Point], _ profileID: UUID) {
        guard let window = frame(profileID), let desktop = controller.desktopSize(profileID),
              desktop.width > 0, desktop.height > 0 else { return }
        let size = SoleilTheme.aiControlRippleSize
        for point in points {
            let x = window.minX + CGFloat(point.x) * window.width / CGFloat(desktop.width)
            let y = window.maxY - CGFloat(point.y) * window.height / CGFloat(desktop.height)
            let panel = OverlayPanel.make(clickThrough: true, level: .statusBar)
            panel.contentView = NSHostingView(rootView: AIRipple())
            panel.setFrame(NSRect(x: x - size / 2, y: y - size / 2, width: size, height: size), display: true)
            panel.orderFrontRegardless()
            ripples.append(panel)
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(900))
                panel.orderOut(nil)
                self?.ripples.removeAll { $0 === panel }
            }
        }
    }
}

private struct AIControlBar: View {
    let client: String
    let paused: Bool
    let caption: String?
    let onPause: () -> Void
    let onStop: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(paused ? Color.secondary : SoleilTheme.aiControlColor)
                .frame(width: 9, height: 9)
            Text(paused ? "Agent 已暂停 · \(client)" : (caption.map { "\(client) · \($0)" } ?? "\(client) 正在操作"))
                .font(.callout.weight(.semibold))
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 4)
            Button(paused ? "继续" : "暂停", action: onPause)
                .controlSize(.small)
            Button("停止", role: .destructive, action: onStop)
                .controlSize(.small)
                .help("立即停止 Agent 操作（⌃⌥⌘.）")
        }
        .padding(.horizontal, 12)
        .frame(width: SoleilTheme.aiControlBarSize.width, height: SoleilTheme.aiControlBarSize.height)
        .soleilGlass(in: Capsule())
        .overlay(Capsule().strokeBorder(SoleilTheme.aiControlColor.opacity(paused ? 0.4 : 0.9), lineWidth: 1.5))
    }
}

private struct AIRipple: View {
    @State private var expanded = false

    var body: some View {
        ZStack {
            Circle()
                .stroke(SoleilTheme.aiControlColor, lineWidth: 3)
                .scaleEffect(expanded ? 1 : 0.2)
                .opacity(expanded ? 0 : 1)
            Circle()
                .fill(SoleilTheme.aiControlColor)
                .frame(width: 10, height: 10)
                .opacity(expanded ? 0 : 0.9)
        }
        .onAppear { withAnimation(.easeOut(duration: 0.8)) { expanded = true } }
    }
}

/// Asks the user, over the session window, whether a client may operate it.
@MainActor
final class AIControlApproval {
    struct Answer {
        var allowed: Bool
        /// 记住这个 Agent was ticked.
        var remember: Bool
    }

    private struct Pending {
        let panel: OverlayPanel
        let continuation: CheckedContinuation<Answer, Never>
    }

    private var pending: [UUID: Pending] = [:]

    /// `headline` and `detail` default to the remote desktop wording.
    func ask(client: String, processID: Int32, device: String, profileID: UUID, engine: EngineStats?,
             headline: String? = nil, detail: String? = nil, canRemember: Bool = false) async -> Answer {
        cancel(profileID)
        return await withCheckedContinuation { continuation in
            let panel = OverlayPanel.make(clickThrough: false, level: .statusBar)
            let view = AIApprovalView(
                client: client, processID: processID,
                headline: headline ?? "\(client) 请求操作 \(device)",
                detail: detail ?? "允许在这个会话里点击、输入和按键。本机键鼠操作时暂停，⌃⌥⌘. 停止。",
                canRemember: canRemember,
                answer: { [weak self] allowed, remember in self?.finish(profileID, Answer(allowed: allowed, remember: remember)) })
            panel.contentView = FirstMouseHostingView(rootView: view)
            var size = SoleilTheme.aiApprovalSize
            if canRemember { size.height += 26 }
            let frame = SessionNoticePlacement.frame(size: size, engine: engine)
            panel.setFrame(frame, display: true)
            panel.orderFrontRegardless()
            NSSound(named: "Tink")?.play()
            pending[profileID] = Pending(panel: panel, continuation: continuation)
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(120))
                self?.finish(profileID, Answer(allowed: false, remember: false))
            }
        }
    }

    func cancel(_ profileID: UUID) {
        finish(profileID, Answer(allowed: false, remember: false))
    }

    private func finish(_ profileID: UUID, _ answer: Answer) {
        guard let entry = pending.removeValue(forKey: profileID) else { return }
        entry.panel.orderOut(nil)
        entry.continuation.resume(returning: answer)
    }
}

private struct AIApprovalView: View {
    let client: String
    let processID: Int32
    let headline: String
    let detail: String
    let canRemember: Bool
    let answer: (Bool, Bool) -> Void
    @State private var remember = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(headline, systemImage: "cursorarrow.click.2")
                .font(.headline)
                .foregroundStyle(SoleilTheme.aiControlColor)
                .lineLimit(2)
            Text(detail)
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
            Text("进程 \(String(processID)) · 名称由客户端自报")
                .font(.caption)
                .foregroundStyle(.secondary)
            if canRemember {
                Toggle("记住这个 Agent", isOn: $remember)
                    .font(.callout)
            }
            HStack {
                Spacer()
                Button("拒绝") { answer(false, false) }
                    .keyboardShortcut(.cancelAction)
                Button("允许") { answer(true, remember) }
                    .buttonStyle(.borderedProminent)
                    .tint(SoleilTheme.aiControlColor)
            }
        }
        .padding(16)
        .frame(width: SoleilTheme.aiApprovalSize.width, height: SoleilTheme.aiApprovalSize.height)
        .soleilGlass(in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
        .overlay(RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius)
            .strokeBorder(SoleilTheme.aiControlColor.opacity(0.8), lineWidth: 2))
    }
}

/// The short note over a session window (like the keyboard mode notice).
@MainActor
final class AIShareNotice {
    private var panel: NSPanel?
    private var dismissTask: Task<Void, Never>?

    func show(_ text: String, warning: Bool, engine: EngineStats?) {
        dismissTask?.cancel()
        let size = SoleilTheme.aiShareNoticeSize
        var frame = SessionNoticePlacement.frame(size: size, engine: engine)
        frame.origin.y -= SoleilTheme.aiControlBarSize.height + 8 // below the control bar, if any
        let window = panel ?? OverlayPanel.make(clickThrough: true)
        let view = Label(text, systemImage: warning ? "exclamationmark.triangle" : "sparkles")
            .font(.callout.weight(.semibold))
            .lineLimit(2)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 12)
            .frame(width: size.width, height: size.height)
            .soleilGlass(in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
        window.contentView = NSHostingView(rootView: view)
        window.setFrame(frame, display: true)
        window.orderFrontRegardless()
        panel = window
        dismissTask = Task { [weak self] in
            do { try await Task.sleep(for: SoleilTheme.aiShareNoticeDuration) } catch { return }
            self?.panel?.orderOut(nil)
        }
    }
}
