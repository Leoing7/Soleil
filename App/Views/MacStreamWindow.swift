import AVFoundation
import AppKit
import CoreMedia
import SoleilCore
import SwiftUI

/// What the small status window of a Mac program says while none of its windows is up.
@Observable
@MainActor
final class MacStreamModel {
    enum Phase: Equatable {
        case preparing(String)
        case permission
        case streaming
        case failed(String)
    }

    let appName: String
    var phase: Phase = .preparing("")
    var status: MacAgent.Status?
    /// Screen Recording allowed, Accessibility not: the user chose to watch only.
    var viewOnly = false
    var requesting = false
    @ObservationIgnored var retry: () -> Void = {}
    @ObservationIgnored var requestPermission: () -> Void = {}

    init(appName: String) {
        self.appName = appName
    }
}

/// One Mac program as windows of its own here, like a Windows RemoteApp: every window of
/// the program (menus and dialogs too) is a borderless window of Soleil at the same place and
/// size, showing that window's own picture, title bar and buttons included. The Mac's usable
/// screen area is laid over this one top left on top left (`MacStreamLayout`), so positions are
/// shared: a move or resize on either side is the same on the other. A small status window
/// shows only while there is nothing else to show (starting, permissions, a lost connection).
@MainActor
final class MacProgramStream: NSObject, NSWindowDelegate {
    /// A mouse button held down in one of the windows.
    private struct Press {
        let window: UInt32
        let button: Int
        let screenDown: NSPoint
        let localOrigin: NSPoint
        let remote: MacStreamRect
        /// The window started moving there (its title bar is being dragged): this copy follows
        /// the mouse here at once instead of waiting for each new position.
        var following = false
    }

    let model: MacStreamModel
    let app: MacApp
    var task: Task<Void, Never>?
    var onClose: () -> Void = {}
    private let statusWindow: NSWindow
    private var stream: RemoteByteStream?
    private var consumer: Task<Void, Never>?
    private let sinks = MacStreamSinks()
    private var windows: [UInt32: MacRemoteWindow] = [:]
    private var layout: MacStreamLayout?
    private var latest: [MacStreamWindow] = []
    private var fitted: Set<UInt32> = []
    /// Where a window was before its zoom button filled the screen with it.
    private var unzoomed: [UInt32: MacStreamRect] = [:]
    private var press: Press?
    private var resizing: UInt32?
    /// Where a window was just put here, until the Mac reports it there too (or a moment passed).
    private var settling: [UInt32: (frame: MacStreamRect, until: Date)] = [:]
    private var lastPlace = Date.distantPast
    private var lastOrder: [UInt32] = []
    private var lastFront: UInt32?
    private var hadWindows = false
    private var closed = false
    var isClosed: Bool { closed }
    private var syncingKey = false
    private var restoring = false
    private(set) var cursor: NSCursor?
    /// The last click here (screen), where typed text is composed.
    private(set) var lastClick: NSPoint?

    init(app: MacApp, device: String) {
        self.app = app
        model = MacStreamModel(appName: app.displayName)
        statusWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 300),
                                styleMask: [.titled, .closable], backing: .buffered, defer: false)
        super.init()
        statusWindow.title = app.displayName
        statusWindow.subtitle = device
        statusWindow.isReleasedWhenClosed = false
        statusWindow.tabbingMode = .disallowed
        statusWindow.contentView = NSHostingView(rootView: MacStreamOverlay(model: model))
        statusWindow.center()
        statusWindow.delegate = self
        observePhase()
    }

    private func observePhase() {
        withObservationTracking {
            if model.phase == .streaming {
                statusWindow.orderOut(nil)
            } else if !closed, !statusWindow.isVisible {
                statusWindow.makeKeyAndOrderFront(nil)
            }
        } onChange: { [weak self] in
            Task { @MainActor in self?.observePhase() }
        }
    }

    /// Brings the program's front window here forward, or the status window.
    func focus() {
        NSApp.activate()
        if model.phase == .streaming, let front = frontWindow(latest), let window = windows[front], window.isVisible {
            window.makeKeyAndOrderFront(nil)
        } else {
            statusWindow.makeKeyAndOrderFront(nil)
        }
    }

    func showStatus() {
        statusWindow.makeKeyAndOrderFront(nil)
    }

    /// Runs `stream` until it ends; pictures go straight to their window's layer off the main thread.
    func play(_ stream: RemoteByteStream) async -> RemoteByteStream.End {
        reset()
        self.stream = stream
        let sinks = sinks
        consumer = Task.detached { [weak self] in
            var parser = MacStreamParser()
            for await chunk in stream.chunks {
                let frames: [MacStreamFrame]
                do {
                    frames = try parser.feed(chunk)
                } catch {
                    stream.stop()
                    break
                }
                for frame in frames {
                    switch frame {
                    case .meta(let meta):
                        DispatchQueue.main.async { MainActor.assumeIsolated { self?.received(meta) } }
                    case .parameterSets(let window, let sets):
                        sinks[window]?.setParameterSets(sets)
                    case .picture(let window, let key, _, let data):
                        if let sink = sinks[window], sink.enqueue(data, key: key) {
                            DispatchQueue.main.async { MainActor.assumeIsolated { self?.firstPicture(window) } }
                        }
                    }
                }
            }
        }
        let end = await withCheckedContinuation { continuation in
            stream.onEnd { continuation.resume(returning: $0) }
        }
        consumer?.cancel()
        consumer = nil
        if self.stream === stream {
            self.stream = nil
            removeWindows()
        }
        return end
    }

    func stop() {
        task?.cancel()
        task = nil
        stream?.stop()
        stream = nil
        consumer?.cancel()
        consumer = nil
    }

    /// Everything goes: the stream, every window, the status window.
    func close() {
        guard !closed else { return }
        closed = true
        stop()
        removeWindows()
        statusWindow.close()
        onClose()
    }

    private func reset() {
        removeWindows()
        layout = nil
        latest = []
        hadWindows = false
        lastFront = nil
        lastOrder = []
    }

    private func removeWindows() {
        for id in Array(windows.keys) { removeWindow(id) }
        sinks.removeAll()
        press = nil
        resizing = nil
        settling = [:]
    }

    func send(_ input: MacStreamInput) {
        if model.viewOnly {
            guard case .keyFrame = input else { return }
        }
        stream?.send(input.line)
    }

    // MARK: What the agent says

    private func received(_ meta: MacStreamMeta) {
        if let error = meta.error {
            if error.contains("TCC") || error.lowercased().contains("declined") {
                model.status = model.status.map { MacAgent.Status(version: $0.version, trusted: $0.trusted, screen: false) }
                model.phase = .permission
                stream?.stop()
            } else if model.phase != .streaming {
                model.phase = .failed("小助手说：\(error)")
            }
            return
        }
        if meta.closed == true {
            if meta.quit == true || hadWindows {
                close()
            } else {
                model.phase = .failed("“\(app.displayName)”没有打开任何窗口。")
                stream?.stop()
            }
            return
        }
        if let display = meta.display {
            if layout == nil {
                let screen = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
                    ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
                layout = MacStreamLayout(remote: display, localLeft: screen.minX, localTop: screen.maxY)
            } else {
                layout?.remote = display
            }
            apply(latest)
        }
        if let cursor = meta.cursor { setCursor(cursor) }
        if let list = meta.windows { apply(list) }
    }

    /// The program's front ordinary window there.
    private func frontWindow(_ list: [MacStreamWindow]) -> UInt32? {
        let attached = MacStreamLayout.attachments(list)
        return list.first { $0.layer == 0 && $0.min != true && attached[$0.id] == nil }?.id
    }

    private func apply(_ list: [MacStreamWindow]) {
        latest = list
        guard let layout else { return }
        let attached = MacStreamLayout.attachments(list)
        let ids = Set(list.map(\.id))
        for id in Array(windows.keys) where !ids.contains(id) { removeWindow(id) }
        let now = Date()
        for info in list.reversed() {
            let window = windows[info.id] ?? makeWindow(info, attached: attached[info.id] != nil)
            window.info = info
            window.setButtons(model.viewOnly ? nil : info.buttons)
            window.setShape(info)
            if !(info.title ?? "").isEmpty { window.title = info.title ?? "" }
            if info.min == true {
                if window.isVisible, !window.isMiniaturized { window.miniaturize(nil) }
                continue
            }
            if window.isMiniaturized {
                restoring = true
                window.deminiaturize(nil)
                restoring = false
            }
            if press?.window == info.id { follow(info) }
            if let settle = settling[info.id] {
                if now < settle.until, !Self.close(settle.frame, info.frame) { continue }
                settling[info.id] = nil
            }
            // Windows attached to one being dragged or settling move with it.
            let owner = attached[info.id]
            if let owner, settling[owner] != nil { continue }
            let following = press?.following == true ? press?.window : nil
            let leading = (following != nil && (following == info.id || following == owner)) || resizing == info.id
            if !leading {
                let frame = layout.localFrame(info.frame)
                window.setContentFrame(NSRect(x: frame.x, y: frame.y, width: frame.w, height: frame.h))
            }
            if window.kind == .normal, !fitted.contains(info.id) { fit(info) }
        }
        for info in list { attach(info.id, to: attached[info.id]) }
        order(list, attached: attached)
        syncKey(list)
    }

    private static func close(_ a: MacStreamRect, _ b: MacStreamRect) -> Bool {
        abs(a.x - b.x) < 2 && abs(a.y - b.y) < 2 && abs(a.w - b.w) < 2 && abs(a.h - b.h) < 2
    }

    private func makeWindow(_ info: MacStreamWindow, attached: Bool) -> MacRemoteWindow {
        let kind: MacRemoteWindow.Kind = info.layer != 0 ? .popup : (attached ? .attached : .normal)
        let window = MacRemoteWindow(info: info, kind: kind)
        window.video.session = self
        window.buttons?.onPress = { [weak self, weak window] kind in
            guard let self, let window else { return }
            self.pressed(kind, in: window)
        }
        window.frameView.onResize = { [weak self, weak window] phase, rect in
            guard let self, let window else { return }
            self.resize(window, phase: phase, to: rect)
        }
        window.delegate = self
        if let icon = app.icon.flatMap(NSImage.init(data:)) { window.miniwindowImage = icon }
        windows[info.id] = window
        let id = info.id
        let stream = stream
        sinks[id] = MacStreamSink(renderer: window.video.renderer) { [weak stream] in
            stream?.send(MacStreamInput.keyFrame(window: id).line)
        }
        send(.keyFrame(window: id))
        return window
    }

    private func removeWindow(_ id: UInt32) {
        sinks[id] = nil
        fitted.remove(id)
        settling[id] = nil
        unzoomed[id] = nil
        if press?.window == id { press = nil }
        if resizing == id { resizing = nil }
        guard let window = windows.removeValue(forKey: id) else { return }
        window.parent?.removeChildWindow(window)
        window.delegate = nil
        window.orderOut(nil)
        window.close()
    }

    /// The first picture of a window: it shows now (never empty).
    private func firstPicture(_ id: UInt32) {
        guard let window = windows[id], !window.isVisible, window.info.min != true else { return }
        let ours = NSApp.keyWindow === statusWindow || NSApp.keyWindow == nil
            || windows.values.contains { $0 === NSApp.keyWindow }
        if window.kind == .normal, NSApp.isActive, ours, frontWindow(latest) == id {
            syncingKey = true
            window.makeKeyAndOrderFront(nil)
            syncingKey = false
        } else {
            window.orderFront(nil)
        }
        window.invalidateShadow()
        attach(id, to: MacStreamLayout.attachments(latest)[id])
        for (child, owner) in MacStreamLayout.attachments(latest) where owner == id { attach(child, to: id) }
        hadWindows = true
        model.phase = .streaming
    }

    /// Windows inside another one move with it.
    private func attach(_ id: UInt32, to owner: UInt32?) {
        guard let window = windows[id] else { return }
        let parent = owner.flatMap { windows[$0] }
        if window.parent === parent { return }
        window.parent?.removeChildWindow(window)
        if let parent, parent.isVisible, window.isVisible { parent.addChildWindow(window, ordered: .above) }
    }

    /// The same stacking as there, among this program's windows.
    private func order(_ list: [MacStreamWindow], attached: [UInt32: UInt32]) {
        let stack = list.filter { $0.layer == 0 && $0.min != true && attached[$0.id] == nil }.map(\.id)
        guard stack != lastOrder else { return }
        lastOrder = stack
        var above: MacRemoteWindow?
        for id in stack.reversed() {
            guard let window = windows[id], window.isVisible else { continue }
            if let above { window.order(.above, relativeTo: above.windowNumber) }
            above = window
        }
    }

    /// When the program's front window changes there (a new document, a dialog), it becomes the
    /// key window here, while one of the program's windows here is.
    private func syncKey(_ list: [MacStreamWindow]) {
        let front = frontWindow(list)
        guard front != lastFront else { return }
        lastFront = front
        guard let front, let window = windows[front], window.isVisible, !window.isKeyWindow, NSApp.isActive,
              windows.values.contains(where: { $0 === NSApp.keyWindow }) else { return }
        syncingKey = true
        window.makeKeyAndOrderFront(nil)
        syncingKey = false
    }

    /// A window too big for this screen, or partly outside it, is moved (and shrunk) there once.
    private func fit(_ info: MacStreamWindow) {
        fitted.insert(info.id)
        guard let layout, let screen = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        let area = layout.remoteFrame(x: screen.minX, y: screen.minY, w: screen.width, h: screen.height)
        let target = MacStreamLayout.fitted(info.frame, inside: area)
        guard !Self.close(target, info.frame) else { return }
        let sized = abs(target.w - info.w) >= 1 || abs(target.h - info.h) >= 1
        send(.place(window: info.id, x: target.x, y: target.y, width: sized ? target.w : nil,
                    height: sized ? target.h : nil))
    }

    // MARK: Moving and resizing

    /// The window moved there while the button is held in it: its title bar is being dragged,
    /// so this copy follows the mouse from now on.
    private func follow(_ info: MacStreamWindow) {
        guard var press, !press.following, press.button == 0, abs(info.w - press.remote.w) < 1,
              abs(info.h - press.remote.h) < 1,
              abs(info.x - press.remote.x) >= 1 || abs(info.y - press.remote.y) >= 1 else { return }
        press.following = true
        self.press = press
        move(press, to: NSEvent.mouseLocation)
    }

    private func move(_ press: Press, to screen: NSPoint) {
        guard let window = windows[press.window] else { return }
        window.setFrameOrigin(NSPoint(x: press.localOrigin.x + screen.x - press.screenDown.x,
                                      y: press.localOrigin.y + screen.y - press.screenDown.y))
    }

    /// The edges of a window dragged here: the copy changes at once, the Mac follows.
    private func resize(_ window: MacRemoteWindow, phase: MacRemoteFrameView.Phase, to rect: NSRect) {
        guard let layout, !model.viewOnly else { return }
        resizing = window.remoteID
        window.setContentFrame(rect)
        let target = layout.remoteFrame(x: rect.minX, y: rect.minY, w: rect.width, h: rect.height)
        let now = Date()
        if phase == .ended || now.timeIntervalSince(lastPlace) > 0.06 {
            lastPlace = now
            send(.place(window: window.remoteID, x: target.x, y: target.y, width: target.w, height: target.h))
        }
        if phase == .ended {
            resizing = nil
            settling[window.remoteID] = (target, now.addingTimeInterval(0.6))
        }
    }

    // MARK: Title bar buttons

    private func pressed(_ kind: MacStreamButton.Kind, in window: MacRemoteWindow) {
        guard !model.viewOnly else { return }
        switch kind {
        case .close, .min:
            send(.button(window: window.remoteID, kind))
        case .zoom:
            zoom(window)
        }
    }

    /// The green button: the window fills the screen here (and there, as far as the Mac's screen
    /// goes); again, it goes back to where it was.
    private func zoom(_ window: MacRemoteWindow) {
        guard let layout, let screen = (window.screen ?? NSScreen.main)?.visibleFrame else { return }
        let local = layout.remoteFrame(x: screen.minX, y: screen.minY, w: screen.width, h: screen.height)
        let display = layout.remote
        let x = max(local.x, display.x)
        let y = max(local.y, display.y)
        let filled = MacStreamRect(x: x, y: y, w: min(local.x + local.w, display.x + display.w) - x,
                                   h: min(local.y + local.h, display.y + display.h) - y)
        guard filled.w >= 100, filled.h >= 100 else { return }
        let id = window.remoteID
        let current = window.info.frame
        let target: MacStreamRect
        if let previous = unzoomed[id], abs(current.x - filled.x) < 4, abs(current.y - filled.y) < 4,
           abs(current.w - filled.w) < 4, abs(current.h - filled.h) < 4 {
            target = previous
            unzoomed[id] = nil
        } else {
            unzoomed[id] = current
            target = filled
        }
        let frame = layout.localFrame(target)
        window.setContentFrame(NSRect(x: frame.x, y: frame.y, width: frame.w, height: frame.h))
        settling[id] = (target, Date().addingTimeInterval(0.8))
        send(.place(window: id, x: target.x, y: target.y, width: target.w, height: target.h))
    }

    // MARK: Input from the windows

    func mouse(_ event: NSEvent, _ kind: MacStreamInput.Mouse, button: Int, in window: MacRemoteWindow) {
        guard let layout else { return }
        let screen = window.convertPoint(toScreen: event.locationInWindow)
        switch kind {
        case .down:
            lastClick = screen
            press = Press(window: window.remoteID, button: button, screenDown: screen, localOrigin: window.frame.origin,
                          remote: window.info.frame)
        case .drag:
            if let press, press.following { move(press, to: screen) }
        case .up:
            if let press, press.following, let moved = windows[press.window] {
                let content = moved.contentFrame
                settling[press.window] = (layout.remoteFrame(x: content.minX, y: content.minY, w: content.width,
                                                             h: content.height), Date().addingTimeInterval(0.6))
            }
            press = nil
        case .move:
            break
        }
        let point = layout.remotePoint(x: screen.x, y: screen.y)
        send(.mouse(kind, button: button, x: point.x, y: point.y,
                    clicks: kind == .down || kind == .up ? max(event.clickCount, 1) : 0,
                    flags: MacStreamView.flags(event.modifierFlags), window: kind == .down ? window.remoteID : nil))
    }

    func scroll(_ event: NSEvent, in window: MacRemoteWindow) {
        guard let layout else { return }
        let screen = window.convertPoint(toScreen: event.locationInWindow)
        let point = layout.remotePoint(x: screen.x, y: screen.y)
        let dx = event.scrollingDeltaX
        let dy = event.scrollingDeltaY
        guard dx != 0 || dy != 0 else { return }
        send(.scroll(x: point.x, y: point.y, dx: dx, dy: dy, pixels: event.hasPreciseScrollingDeltas))
    }

    private func setCursor(_ shape: MacStreamCursor) {
        guard let data = Data(base64Encoded: shape.png), let image = NSImage(data: data) else { return }
        image.size = NSSize(width: shape.w, height: shape.h)
        let cursor = NSCursor(image: image, hotSpot: NSPoint(x: shape.x, y: shape.y))
        self.cursor = cursor
        let mouse = NSEvent.mouseLocation
        if NSApp.isActive, windows.values.contains(where: { $0.isVisible && $0.contentFrame.contains(mouse) }) {
            cursor.set()
        }
    }

    // MARK: NSWindowDelegate

    func windowDidBecomeKey(_ notification: Notification) {
        guard let window = notification.object as? MacRemoteWindow else { return }
        window.makeFirstResponder(window.video)
        if !syncingKey, window.kind == .normal, !model.viewOnly {
            lastFront = window.remoteID
            send(.focus(window: window.remoteID))
        }
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        guard !restoring, let window = notification.object as? MacRemoteWindow else { return }
        send(.restore(window: window.remoteID))
    }

    func windowWillClose(_ notification: Notification) {
        guard notification.object as? NSWindow === statusWindow, !closed else { return }
        close()
    }
}

/// The sinks of a stream's windows, for its reading task.
final class MacStreamSinks: @unchecked Sendable {
    private let lock = NSLock()
    private var sinks: [UInt32: MacStreamSink] = [:]

    subscript(id: UInt32) -> MacStreamSink? {
        get { lock.withLock { sinks[id] } }
        set { lock.withLock { sinks[id] = newValue } }
    }

    func removeAll() {
        lock.withLock { sinks.removeAll() }
    }
}

/// One window of a Mac program. Ordinary windows get a thin, all but invisible margin to grab
/// their edges by (the Mac's own resize areas lie outside its windows, where there is no
/// picture); menus and windows attached to another one have none.
@MainActor
final class MacRemoteWindow: NSWindow {
    enum Kind {
        case normal
        case attached
        case popup
    }

    let kind: Kind
    let remoteID: UInt32
    let margin: CGFloat
    let video: MacStreamView
    let frameView: MacRemoteFrameView
    /// Close, minimize and zoom, drawn here where the Mac's are (ordinary windows only).
    let buttons: MacWindowButtons?
    var info: MacStreamWindow

    init(info: MacStreamWindow, kind: Kind) {
        self.kind = kind
        self.info = info
        remoteID = info.id
        margin = kind == .normal ? 6 : 0
        video = MacStreamView()
        buttons = kind == .normal ? MacWindowButtons() : nil
        if let buttons { video.addSubview(buttons) }
        frameView = MacRemoteFrameView(margin: margin, video: video, buttons: buttons)
        super.init(contentRect: .zero, styleMask: kind == .normal ? [.borderless, .miniaturizable] : [.borderless],
                   backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isReleasedWhenClosed = false
        tabbingMode = .disallowed
        acceptsMouseMovedEvents = true
        title = info.title ?? ""
        switch kind {
        case .normal:
            collectionBehavior = [.managed, .participatesInCycle, .fullScreenNone]
        case .attached:
            collectionBehavior = [.managed, .ignoresCycle, .fullScreenNone]
            isExcludedFromWindowsMenu = true
        case .popup:
            level = info.layer >= 101 ? .popUpMenu : .floating
            collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
            isExcludedFromWindowsMenu = true
        }
        contentView = frameView
        video.window(self)
    }

    override var canBecomeKey: Bool { kind == .normal }
    override var canBecomeMain: Bool { kind == .normal }

    /// The picture's frame on screen.
    var contentFrame: NSRect { frame.insetBy(dx: margin, dy: margin) }

    func setContentFrame(_ rect: NSRect) {
        let target = rect.insetBy(dx: -margin, dy: -margin)
        guard target != frame else { return }
        let resized = target.size != frame.size
        setFrame(target, display: resized)
        if resized { invalidateShadow() }
    }

    /// The picture's rounded corners, and only its opaque part when it has transparent margins.
    func setShape(_ info: MacStreamWindow) {
        var insets = NSEdgeInsetsZero
        if let content = info.content {
            insets = NSEdgeInsets(top: content.y, left: content.x, bottom: max(0, info.h - content.y - content.h),
                                  right: max(0, info.w - content.x - content.w))
        }
        guard video.setShape(radius: CGFloat(info.radius ?? 0), insets: insets) else { return }
        invalidateShadow()
    }

    func setButtons(_ list: [MacStreamButton]?) {
        buttons?.show(list ?? [])
    }
}

/// A remote window's close, minimize and zoom buttons as this Mac's own (hover glyphs,
/// active and inactive look), where the Mac has them. macOS covers a captured window's buttons
/// with its "being shared" badge, which the agent paints over.
@MainActor
final class MacWindowButtons: NSView {
    var onPress: (MacStreamButton.Kind) -> Void = { _ in }
    private var shown: [MacStreamButton] = []
    private var controls: [MacStreamButton.Kind: NSButton] = [:]
    private var inside = false
    private var trackingArea: NSTrackingArea?

    init() {
        super.init(frame: .zero)
        isHidden = true
        let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        let kinds: [(MacStreamButton.Kind, NSWindow.ButtonType)] = [(.close, .closeButton),
                                                                    (.min, .miniaturizeButton), (.zoom, .zoomButton)]
        for (kind, type) in kinds {
            guard let button = NSWindow.standardWindowButton(type, for: style) else { continue }
            button.target = self
            button.action = #selector(press(_:))
            button.tag = kinds.firstIndex { $0.0 == kind } ?? 0
            button.isHidden = true
            addSubview(button)
            controls[kind] = button
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    func show(_ list: [MacStreamButton]) {
        guard list != shown else { return }
        shown = list
        let union = list.reduce(NSRect.null) { $0.union(NSRect(x: $1.x, y: $1.y, width: $1.w, height: $1.h)) }
        isHidden = union.isNull
        guard !union.isNull else { return }
        frame = union.insetBy(dx: -2, dy: -2).integral
        for (kind, button) in controls {
            guard let spot = list.first(where: { $0.k == kind }) else {
                button.isHidden = true
                continue
            }
            let size = button.frame.size
            button.setFrameOrigin(NSPoint(x: (spot.x + spot.w / 2 - size.width / 2 - frame.minX).rounded(),
                                          y: (spot.y + spot.h / 2 - size.height / 2 - frame.minY).rounded()))
            button.isEnabled = spot.on
            button.isHidden = false
        }
    }

    @objc private func press(_ sender: NSButton) {
        let kinds: [MacStreamButton.Kind] = [.close, .min, .zoom]
        guard kinds.indices.contains(sender.tag) else { return }
        onPress(kinds[sender.tag])
    }

    /// Clicks between the buttons fall through to the picture (the title bar there).
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self ? nil : hit
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) { hover(true) }
    override func mouseExited(with event: NSEvent) { hover(false) }

    private func hover(_ value: Bool) {
        inside = value
        for button in controls.values { button.needsDisplay = true }
    }

    /// Asked by the standard buttons: show their glyphs while the mouse is over the group.
    @objc func _mouseInGroup(_ button: NSButton) -> Bool { inside }
}

/// The window's root: the picture inset by the margin, the edges to resize it by around it.
@MainActor
final class MacRemoteFrameView: NSView {
    enum Phase {
        case began, changed, ended
    }

    private struct Edges: OptionSet {
        let rawValue: Int
        static let left = Edges(rawValue: 1)
        static let right = Edges(rawValue: 2)
        static let bottom = Edges(rawValue: 4)
        static let top = Edges(rawValue: 8)
    }

    let margin: CGFloat
    let video: MacStreamView
    private weak var buttons: MacWindowButtons?
    var onResize: (Phase, NSRect) -> Void = { _, _ in }
    private var drag: (edges: Edges, mouse: NSPoint, frame: NSRect)?
    private var trackingArea: NSTrackingArea?

    init(margin: CGFloat, video: MacStreamView, buttons: MacWindowButtons?) {
        self.margin = margin
        self.video = video
        self.buttons = buttons
        super.init(frame: .zero)
        wantsLayer = true
        // Not quite transparent, so the margin takes clicks instead of passing them on.
        layer?.backgroundColor = margin > 0 ? NSColor(white: 0, alpha: 1.0 / 255).cgColor : nil
        video.autoresizingMask = [.width, .height]
        addSubview(video)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        video.frame = bounds.insetBy(dx: margin, dy: margin)
    }

    override func resizeSubviews(withOldSize oldSize: NSSize) {
        video.frame = bounds.insetBy(dx: margin, dy: margin)
    }

    private func edges(at point: NSPoint) -> Edges {
        guard margin > 0 else { return [] }
        let content = bounds.insetBy(dx: margin, dy: margin)
        let corner = margin + 8
        var edges: Edges = []
        if point.x < content.minX + 2 { edges.insert(.left) }
        if point.x > content.maxX - 2 { edges.insert(.right) }
        if point.y < content.minY + 2 { edges.insert(.bottom) }
        if point.y > content.maxY - 2 { edges.insert(.top) }
        if edges.contains(.left) || edges.contains(.right) {
            if point.y < bounds.minY + corner { edges.insert(.bottom) }
            if point.y > bounds.maxY - corner { edges.insert(.top) }
        }
        if edges.contains(.top) || edges.contains(.bottom) {
            if point.x < bounds.minX + corner { edges.insert(.left) }
            if point.x > bounds.maxX - corner { edges.insert(.right) }
        }
        return edges
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard bounds.contains(local) else { return nil }
        guard edges(at: local).isEmpty else { return self }
        if let buttons, !buttons.isHidden, let hit = buttons.hitTest(video.convert(point, from: superview)) {
            return hit
        }
        return video
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        guard margin > 0 else { return }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .cursorUpdate, .activeInActiveApp, .inVisibleRect],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        trackingArea = area
    }

    private func cursor(for edges: Edges) -> NSCursor? {
        let position: NSCursor.FrameResizePosition
        switch edges {
        case [.top, .left]: position = .topLeft
        case [.top, .right]: position = .topRight
        case [.bottom, .left]: position = .bottomLeft
        case [.bottom, .right]: position = .bottomRight
        case .top: position = .top
        case .bottom: position = .bottom
        case .left: position = .left
        case .right: position = .right
        default: return nil
        }
        return NSCursor.frameResize(position: position, directions: .all)
    }

    override func cursorUpdate(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        (cursor(for: edges(at: point)) ?? video.session?.cursor ?? .arrow).set()
    }

    override func mouseMoved(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if let cursor = cursor(for: edges(at: point)) { cursor.set() }
    }

    override func mouseDown(with event: NSEvent) {
        guard let window else { return }
        let point = convert(event.locationInWindow, from: nil)
        let edges = edges(at: point)
        guard !edges.isEmpty else { return }
        drag = (edges, NSEvent.mouseLocation, window.frame.insetBy(dx: margin, dy: margin))
        onResize(.began, drag!.frame)
    }

    override func mouseDragged(with event: NSEvent) {
        guard let frame = resized() else { return }
        onResize(.changed, frame)
    }

    override func mouseUp(with event: NSEvent) {
        guard let frame = resized() else { return }
        drag = nil
        onResize(.ended, frame)
    }

    private func resized() -> NSRect? {
        guard let drag else { return nil }
        let mouse = NSEvent.mouseLocation
        let dx = mouse.x - drag.mouse.x
        let dy = mouse.y - drag.mouse.y
        var frame = drag.frame
        let minimum = NSSize(width: 160, height: 100)
        if drag.edges.contains(.left) {
            let width = max(minimum.width, frame.width - dx)
            frame.origin.x = frame.maxX - width
            frame.size.width = width
        }
        if drag.edges.contains(.right) { frame.size.width = max(minimum.width, frame.width + dx) }
        if drag.edges.contains(.bottom) {
            let height = max(minimum.height, frame.height - dy)
            frame.origin.y = frame.maxY - height
            frame.size.height = height
        }
        if drag.edges.contains(.top) { frame.size.height = max(minimum.height, frame.height + dy) }
        return frame.integral
    }
}

/// Builds CMSampleBuffers from the agent's AVCC pictures and hands them to the renderer, which
/// decodes them in hardware and shows each at once. Used only by the stream's reading task.
final class MacStreamSink: @unchecked Sendable {
    private let renderer: AVSampleBufferVideoRenderer
    private let requestKeyFrame: @Sendable () -> Void
    private var format: CMVideoFormatDescription?
    private var waitingForKey = true
    private let lock = NSLock()
    private var shown = false

    init(renderer: AVSampleBufferVideoRenderer, requestKeyFrame: @escaping @Sendable () -> Void) {
        self.renderer = renderer
        self.requestKeyFrame = requestKeyFrame
    }

    func setParameterSets(_ sets: [Data]) {
        guard !sets.isEmpty else { return }
        let copies = sets.map { [UInt8]($0) }
        var description: CMVideoFormatDescription?
        let pointers = copies.map { bytes -> UnsafePointer<UInt8> in
            let pointer = UnsafeMutablePointer<UInt8>.allocate(capacity: max(bytes.count, 1))
            pointer.initialize(from: bytes, count: bytes.count)
            return UnsafePointer(pointer)
        }
        defer { for pointer in pointers { UnsafeMutablePointer(mutating: pointer).deallocate() } }
        let status = CMVideoFormatDescriptionCreateFromH264ParameterSets(
            allocator: nil, parameterSetCount: pointers.count, parameterSetPointers: pointers,
            parameterSetSizes: copies.map(\.count), nalUnitHeaderLength: 4, formatDescriptionOut: &description)
        guard status == noErr, let description else { return }
        if let format, CMFormatDescriptionEqual(format, otherFormatDescription: description) { return }
        format = description
    }

    /// True for the first picture shown.
    func enqueue(_ data: Data, key: Bool) -> Bool {
        guard let format else { return false }
        if renderer.status == .failed {
            renderer.flush()
            waitingForKey = true
            requestKeyFrame()
            return false
        }
        if waitingForKey {
            guard key else { return false }
            waitingForKey = false
        }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: data.count,
                                                 blockAllocator: nil, customBlockSource: nil, offsetToData: 0,
                                                 dataLength: data.count, flags: kCMBlockBufferAssureMemoryNowFlag,
                                                 blockBufferOut: &block) == noErr, let block else { return false }
        let copied = data.withUnsafeBytes { bytes in
            CMBlockBufferReplaceDataBytes(with: bytes.baseAddress!, blockBuffer: block, offsetIntoDestination: 0,
                                          dataLength: data.count)
        }
        guard copied == noErr else { return false }
        var sample: CMSampleBuffer?
        var size = data.count
        guard CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format,
                                        sampleCount: 1, sampleTimingEntryCount: 0, sampleTimingArray: nil,
                                        sampleSizeEntryCount: 1, sampleSizeArray: &size,
                                        sampleBufferOut: &sample) == noErr, let sample else { return false }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
           CFArrayGetCount(attachments) > 0 {
            let dictionary = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(dictionary,
                                 Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                                 Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        renderer.enqueue(sample)
        return lock.withLock {
            defer { shown = true }
            return !shown
        }
    }
}

/// One window's picture and its input: the mouse in the Mac's points, keys as Mac key codes for
/// commands and shortcuts, typed text as text after this Mac's input method composed it.
@MainActor
final class MacStreamView: NSView, @preconcurrency NSTextInputClient {
    let displayLayer = AVSampleBufferDisplayLayer()
    /// The window's shape: rounded, and only the opaque part of windows with transparent margins
    /// (the picture has no transparency). A clipping layer with rounded corners, not a mask: a
    /// mask makes the video render off screen once more for every picture.
    private let clip = CALayer()
    private var insets = NSEdgeInsetsZero
    var renderer: AVSampleBufferVideoRenderer { displayLayer.sampleBufferRenderer }
    weak var session: MacProgramStream?
    private weak var owner: MacRemoteWindow?
    private var radius: CGFloat = -1
    private var marked = NSMutableAttributedString()
    private let markedLabel = NSTextField(labelWithString: "")
    private var commandDuringEvent = false
    /// The key being handed to the input method, while it is.
    private var keyEvent: NSEvent?
    private var rawKeysDown: Set<UInt16> = []
    private var trackingArea: NSTrackingArea?

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = nil
        displayLayer.videoGravity = .resize
        clip.masksToBounds = true
        clip.cornerCurve = .continuous
        clip.addSublayer(displayLayer)
        layer?.addSublayer(clip)
        markedLabel.font = .systemFont(ofSize: 15)
        markedLabel.textColor = .white
        markedLabel.drawsBackground = true
        markedLabel.backgroundColor = NSColor.black.withAlphaComponent(0.75)
        markedLabel.isHidden = true
        addSubview(markedLabel)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func window(_ window: MacRemoteWindow) {
        owner = window
    }

    /// True when it changed.
    func setShape(radius value: CGFloat, insets edges: NSEdgeInsets) -> Bool {
        let same = abs(value - radius) < 0.5 && edges.top == insets.top && edges.left == insets.left
            && edges.bottom == insets.bottom && edges.right == insets.right
        guard !same else { return false }
        radius = value
        insets = edges
        placeShape()
        return true
    }

    private func placeShape() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        clip.cornerRadius = max(radius, 0)
        let width = max(0, bounds.width - insets.left - insets.right)
        let height = max(0, bounds.height - insets.top - insets.bottom)
        // A flipped view's layer is geometry flipped, and the clip inherits it.
        let top = layer?.isGeometryFlipped ?? true ? insets.top : insets.bottom
        clip.frame = CGRect(x: insets.left, y: top, width: width, height: height)
        displayLayer.frame = CGRect(x: -insets.left, y: -top, width: bounds.width, height: bounds.height)
        CATransaction.commit()
    }

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func layout() {
        super.layout()
        placeShape()
        placeMarkedLabel()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .cursorUpdate, .activeInActiveApp, .inVisibleRect],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        trackingArea = area
    }

    override func cursorUpdate(with event: NSEvent) {
        (session?.cursor ?? .arrow).set()
    }

    static func flags(_ flags: NSEvent.ModifierFlags) -> UInt64 {
        UInt64(flags.intersection(.deviceIndependentFlagsMask).rawValue)
    }

    // MARK: Mouse

    private func mouse(_ event: NSEvent, _ kind: MacStreamInput.Mouse, button: Int) {
        guard let owner else { return }
        session?.mouse(event, kind, button: button, in: owner)
    }

    override func mouseMoved(with event: NSEvent) {
        (session?.cursor ?? .arrow).set()
        mouse(event, .move, button: 0)
    }

    override func mouseDown(with event: NSEvent) {
        if window?.isKeyWindow == true { window?.makeFirstResponder(self) }
        mouse(event, .down, button: 0)
    }

    override func mouseDragged(with event: NSEvent) { mouse(event, .drag, button: 0) }
    override func mouseUp(with event: NSEvent) { mouse(event, .up, button: 0) }
    override func rightMouseDown(with event: NSEvent) { mouse(event, .down, button: 1) }
    override func rightMouseDragged(with event: NSEvent) { mouse(event, .drag, button: 1) }
    override func rightMouseUp(with event: NSEvent) { mouse(event, .up, button: 1) }
    override func otherMouseDown(with event: NSEvent) { mouse(event, .down, button: 2) }
    override func otherMouseDragged(with event: NSEvent) { mouse(event, .drag, button: 2) }
    override func otherMouseUp(with event: NSEvent) { mouse(event, .up, button: 2) }

    override func scrollWheel(with event: NSEvent) {
        guard let owner else { return }
        session?.scroll(event, in: owner)
    }

    // MARK: Keys

    private func send(_ input: MacStreamInput) {
        session?.send(input)
    }

    /// ⌘ shortcuts go to the program (⌘W closes its window, ⌘Q quits it), except hiding
    /// Soleil and cycling its windows.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.type == .keyDown, window?.firstResponder === self,
              event.modifierFlags.contains(.command) else { return super.performKeyEquivalent(with: event) }
        let local: Set<String> = ["h", "`"]
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
        if local.contains(key), !event.modifierFlags.contains(.control) {
            return super.performKeyEquivalent(with: event)
        }
        // AppKit never sends the key-up of a ⌘ shortcut: both go now.
        let flags = Self.flags(event.modifierFlags)
        send(.key(code: event.keyCode, down: true, flags: flags))
        send(.key(code: event.keyCode, down: false, flags: flags))
        return true
    }

    override func keyDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) || event.modifierFlags.contains(.command) {
            sendRaw(event)
            return
        }
        commandDuringEvent = false
        keyEvent = event
        let handled = inputContext?.handleEvent(event) ?? false
        keyEvent = nil
        if !handled || commandDuringEvent { sendRaw(event) }
    }

    override func keyUp(with event: NSEvent) {
        guard rawKeysDown.remove(event.keyCode) != nil else { return }
        send(.key(code: event.keyCode, down: false, flags: Self.flags(event.modifierFlags)))
    }

    private func sendRaw(_ event: NSEvent) {
        rawKeysDown.insert(event.keyCode)
        send(.key(code: event.keyCode, down: true, flags: Self.flags(event.modifierFlags)))
    }

    override func doCommand(by selector: Selector) {
        commandDuringEvent = true
    }

    // MARK: NSTextInputClient

    func insertText(_ string: Any, replacementRange: NSRange) {
        let text = (string as? NSAttributedString)?.string ?? (string as? String) ?? ""
        let hadMarked = marked.length > 0
        setMarked(NSAttributedString())
        guard !text.isEmpty else { return }
        // A key typed straight through (no composing) goes as that key, so programs that read
        // key codes (space in Finder, games) see it; function keys come as private-use characters.
        if !hadMarked, let keyEvent, keyEvent.characters == text
            || text.unicodeScalars.allSatisfy({ (0xF700...0xF8FF).contains($0.value) }) {
            commandDuringEvent = true
            return
        }
        send(.text(text))
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        let text = (string as? NSAttributedString) ?? NSAttributedString(string: (string as? String) ?? "")
        setMarked(text)
    }

    func unmarkText() {
        setMarked(NSAttributedString())
    }

    private func setMarked(_ text: NSAttributedString) {
        marked = NSMutableAttributedString(attributedString: text)
        markedLabel.stringValue = text.string
        markedLabel.isHidden = text.length == 0
        placeMarkedLabel()
    }

    /// Where the last click was, in this view (it may have been in another window of the program).
    private var clickPoint: NSPoint {
        guard let window, let screen = session?.lastClick else { return NSPoint(x: 20, y: 20) }
        let inWindow = window.convertPoint(fromScreen: screen)
        return convert(inWindow, from: nil)
    }

    private func placeMarkedLabel() {
        guard !markedLabel.isHidden else { return }
        markedLabel.sizeToFit()
        let click = clickPoint
        let origin = NSPoint(x: min(max(click.x, 4), max(bounds.width - markedLabel.frame.width - 4, 4)),
                             y: min(max(click.y + 8, 4), max(bounds.height - markedLabel.frame.height - 4, 4)))
        markedLabel.setFrameOrigin(origin)
    }

    func selectedRange() -> NSRange { NSRange(location: marked.length, length: 0) }

    func markedRange() -> NSRange {
        marked.length > 0 ? NSRange(location: 0, length: marked.length) : NSRange(location: NSNotFound, length: 0)
    }

    func hasMarkedText() -> Bool { marked.length > 0 }

    func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? {
        nil
    }

    func validAttributesForMarkedText() -> [NSAttributedString.Key] { [.underlineStyle] }

    /// Under the composing text, so the candidate list opens next to it.
    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        let click = clickPoint
        let rect = markedLabel.isHidden ? NSRect(x: click.x, y: click.y + 8, width: 1, height: 20) : markedLabel.frame
        guard let window else { return .zero }
        return window.convertToScreen(convert(rect, to: nil))
    }

    func characterIndex(for point: NSPoint) -> Int { NSNotFound }
}

/// The status window: starting, permissions, a lost connection.
struct MacStreamOverlay: View {
    let model: MacStreamModel

    var body: some View {
        content
            .multilineTextAlignment(.center)
            .frame(maxWidth: 400)
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .soleilAccentTint()
    }

    @ViewBuilder private var content: some View {
        switch model.phase {
        case .preparing(let text):
            VStack(spacing: 12) {
                ProgressView().controlSize(.small)
                Text(text.isEmpty ? "正在准备" : text)
            }
        case .streaming:
            EmptyView()
        case .failed(let reason):
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle").font(.system(size: 30))
                Text("没能打开“\(model.appName)”").font(.headline)
                Text(reason).foregroundStyle(.secondary)
                Button("重新连接") { model.retry() }
                    .keyboardShortcut(.defaultAction)
            }
        case .permission:
            permission
        }
    }

    private var permission: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.shield").font(.system(size: 30))
            Text("Mac 上的小助手还需要权限").font(.headline)
            VStack(alignment: .leading, spacing: 6) {
                row("屏幕录制：用来取这个程序的画面", allowed: model.status?.screen)
                row("辅助功能：用来把鼠标和键盘送给它", allowed: model.status?.trusted)
            }
            Text("点“在 Mac 上请求”后，那台 Mac 的屏幕上会弹出系统询问。用远程桌面连上去，在“系统设置 › 隐私与安全性”里打开 SoleilAgent，再点“重试”。")
                .foregroundStyle(.secondary)
            HStack {
                Button("在 Mac 上请求") { model.requestPermission() }
                    .disabled(model.requesting)
                Button("重试") { model.retry() }
                    .keyboardShortcut(.defaultAction)
                if model.status?.screen == true, model.status?.trusted == false {
                    Button("只看画面") {
                        model.viewOnly = true
                        model.retry()
                    }
                }
            }
            if model.requesting {
                ProgressView().controlSize(.small)
            }
        }
    }

    private func row(_ text: String, allowed: Bool?) -> some View {
        HStack(spacing: 8) {
            Image(systemName: allowed == true ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(allowed == true ? Color.green : Color.secondary)
            Text(text)
        }
    }
}
