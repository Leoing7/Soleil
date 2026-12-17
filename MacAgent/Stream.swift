// SoleilAgent stream: every window of one program as its own H.264 picture, input back from
// Soleil, which shows each of them as a window of its own (no frame of its own around them).
//
//   SoleilAgent stream --watch <pid> [--fps <n>] [--kbps <n>] <bundle id>
//
// stdout carries frames: "LR", a type byte, a big-endian UInt32 length, the payload.
//   1  JSON, one of:
//      {"display":{"x":…,"y":…,"w":…,"h":…}}   the usable part (below the menu bar, beside the
//          Dock) of the screen the program is on, in global points (top left)
//      {"windows":[{"id","x","y","w","h","layer","scale","title","radius","min","buttons","content"},…]}
//          every window of the program, front to back, whenever anything about them changes;
//          buttons: [{"k":"close|min|zoom","x","y","w","h","on"}] from the window's top left;
//          content: {"x","y","w","h"} the opaque part when the window has transparent margins
//          (menus keep room for their shadow), from its top left; radius: that part's corners
//      {"cursor":{"png":"<base64>","x":…,"y":…,"w":…,"h":…}}   the pointer's shape when it
//          changes (hot spot and size in points)
//      {"closed":true}   the program has had no window for a while
//      {"closed":true,"quit":true}   the program quit
//      {"error":"…"}
//   2  UInt32 window id, then that window's H.264 parameter sets (before every key frame):
//      UInt16 count, then UInt16 length + bytes each.
//   3  UInt32 window id, flags byte (1 = key frame), UInt64 capture time in microseconds, the
//      AVCC sample (4-byte lengths).
// stdin carries JSON lines, positions in global points (top left):
//   {"t":"m","k":"move|down|up|drag","b":0,"x":…,"y":…,"c":1,"f":<flags>,"w":<window>}
//   {"t":"w","x":…,"y":…,"dx":…,"dy":…,"p":1}            scroll (p: pixels, else lines)
//   {"t":"k","c":<key code>,"d":1,"f":<flags>}           key down/up (Mac key codes)
//   {"t":"s","s":"…"}                                    text from the local input method
//   {"t":"kf","w":<window>}                              a key frame for that window
//   {"t":"focus","w":<window>}                           the program and that window to the front
//   {"t":"place","w":…,"x":…,"y":…[,"width":…,"height":…]}  move (and resize) a window
//   {"t":"restore","w":…}                                un-minimize a window
//   {"t":"btn","w":…,"k":"close|min"}                     a title bar button of a window
//
// Each window is captured on its own (SCContentFilter(desktopIndependentWindow:)), so windows of
// other programs never show in it, even where they cover it, and nothing of them leaves the Mac.

import AppKit
import Carbon.HIToolbox
import CoreMedia
import ScreenCaptureKit
import VideoToolbox

final class FrameWriter: @unchecked Sendable {
    private let queue = DispatchQueue(label: "writer")
    private let lock = NSLock()
    private var pending = 0
    /// Over this much queued, pictures are dropped until the next key frame.
    let limit = 6 << 20

    var backlog: Int { lock.lock(); defer { lock.unlock() }; return pending }

    func send(_ type: UInt8, _ payload: Data) {
        var frame = Data([0x4C, 0x52, type])
        var length = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
        frame.append(payload)
        lock.lock(); pending += frame.count; lock.unlock()
        queue.async { [self] in
            frame.withUnsafeBytes { buffer in
                var offset = 0
                while offset < buffer.count {
                    let written = write(1, buffer.baseAddress! + offset, buffer.count - offset)
                    if written > 0 { offset += written } else if errno != EINTR { exit(0) }
                }
            }
            lock.lock(); pending -= frame.count; lock.unlock()
        }
    }

    func json(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
        send(1, data)
    }
}

/// One window's encoder; touched only on the capture queue.
final class WindowCapture {
    let id: CGWindowID
    let scale: Double
    var bitrate: Int
    var encoder: VTCompressionSession?
    var size = (0, 0)
    var forceKey = true
    var dropping = false
    /// Frames left in which to measure the window's shape (it may still be fading in).
    var shapeFrames = 10
    var shape: (CGRect, Double)?
    /// Where the window's buttons are (points from its top left): macOS draws its "being shared"
    /// badge there while the window is captured, so the spot is painted over with the title bar
    /// beside it and Soleil draws buttons of its own.
    var erase: CGRect?
    /// The last picture encoded, rows packed: macOS 27 hands over a captured window about 30
    /// times a second, marked dirty all over, even when nothing in it changed, and each picture
    /// sent costs the viewing Mac a decode and a composite.
    var previous: [UInt8] = []

    init(id: CGWindowID, scale: Double, bitrate: Int) {
        self.id = id
        self.scale = scale
        self.bitrate = bitrate
    }
}

final class ProgramStreamer: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    /// What is known of one of the program's windows (main thread).
    private struct Tracked {
        var frame: CGRect
        var layer: Int
        var title: String
        var minimized = false
        var radius = 0.0
        /// The opaque part, in points from the top left, when it is not the whole window.
        var content: CGRect?
        var scale = 2.0
        var stream: SCStream?
        /// Nil until Accessibility told; looked up again after a resize.
        var buttons: [Button]?
        var buttonTries = 0
        var buttonsDue = true
    }

    /// A title bar button, in points from the window's top left.
    private struct Button: Equatable {
        var kind: String
        var rect: CGRect
        var enabled: Bool
    }

    let bundleID: String
    let fps: Int
    let bitrate: Int
    let watched: pid_t
    let writer = FrameWriter()
    private let captureQueue = DispatchQueue(label: "capture")
    private var app: NSRunningApplication?
    private var tracked: [CGWindowID: Tracked] = [:]
    private var order: [CGWindowID] = []
    private var needCapture: Set<CGWindowID> = []
    private var fetching = false
    private var lastWindows = Data()
    private var lastDisplay = CGRect.null
    private var axWindows: [CGWindowID: AXUIElement] = [:]
    private var keep: [AnyObject] = []
    private let source = CGEventSource(stateID: .hidSystemState)
    private var seenRunning = false
    private var hadWindows = false
    private var emptySince: Date?
    private var closedSent = false
    private var ended = false
    private var ticks = 0
    private var cursorKey = 0
    private var captureError = false
    private let startedAt = Date()
    /// Capture queue only.
    private var captures: [ObjectIdentifier: WindowCapture] = [:]

    init(bundleID: String, fps: Int, kbps: Int, watched: pid_t) {
        self.bundleID = bundleID
        self.fps = fps
        self.bitrate = kbps * 1000
        self.watched = watched
    }

    func start() {
        let exitSource = DispatchSource.makeProcessSource(identifier: watched, eventMask: .exit, queue: .main)
        exitSource.setEventHandler { exit(0) }
        exitSource.resume()
        keep.append(exitSource)
        if kill(watched, 0) != 0, errno == ESRCH { exit(0) }
        for number in [SIGTERM, SIGHUP, SIGINT] {
            signal(number, SIG_IGN)
            let signalSource = DispatchSource.makeSignalSource(signal: number, queue: .main)
            signalSource.setEventHandler { exit(0) }
            signalSource.resume()
            keep.append(signalSource)
        }
        let timer = Timer(timeInterval: 1.0 / 30, repeats: true) { [unowned self] _ in self.follow() }
        RunLoop.main.add(timer, forMode: .common)
        keep.append(timer)
        let cursorTimer = Timer(timeInterval: 0.05, repeats: true) { [unowned self] _ in self.followCursor() }
        RunLoop.main.add(cursorTimer, forMode: .common)
        keep.append(cursorTimer)
        Thread.detachNewThread { [unowned self] in self.readInput() }
        follow()
    }

    // MARK: The windows

    private func runningApp() -> NSRunningApplication? {
        if let app, !app.isTerminated { return app }
        app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first { !$0.isTerminated }
        axWindows = [:]
        return app
    }

    /// The program's windows on screen, front to back. The menu bar and status items (layers 24
    /// and 25) are the system's to show.
    private func onScreen(_ pid: pid_t) -> [(id: CGWindowID, frame: CGRect, layer: Int, title: String)] {
        let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        var result: [(id: CGWindowID, frame: CGRect, layer: Int, title: String)] = []
        for entry in info {
            guard (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue,
                  layer >= 0, layer < 1000, layer != 24, layer != 25,
                  let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds),
                  rect.width >= (layer == 0 ? 20 : 2), rect.height >= (layer == 0 ? 20 : 2),
                  ((entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0) > 0,
                  let id = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { continue }
            result.append((id, rect, layer, entry[kCGWindowName as String] as? String ?? ""))
            if result.count >= 64 { break }
        }
        return result.filter { entry in !result.contains { Self.isShareIndicator(entry, over: $0) } }
    }

    /// While a window is captured, macOS lays a small "being shared" badge of its own over the
    /// window's buttons: a 66 × 20 window named "Window" in the program's own list. It is not the
    /// program's, and the captured window already has its buttons underneath.
    private static func isShareIndicator(_ entry: (id: CGWindowID, frame: CGRect, layer: Int, title: String),
                                         over window: (id: CGWindowID, frame: CGRect, layer: Int, title: String)) -> Bool {
        entry.id != window.id && entry.layer == 0 && window.layer == 0 && entry.title == "Window"
            && entry.frame.width <= 90 && entry.frame.height <= 30
            && window.frame.width > 120 && window.frame.contains(entry.frame)
            && entry.frame.minY - window.frame.minY < 40 && entry.frame.minX - window.frame.minX < 40
    }

    /// Thirty times a second: which windows there are, where, how big.
    private func follow() {
        guard !ended else { return }
        ticks += 1
        guard let app = runningApp() else {
            if seenRunning || Date().timeIntervalSince(startedAt) > 30 {
                ended = true
                writer.json(["closed": true, "quit": true])
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { exit(0) }
            }
            return
        }
        seenRunning = true
        // Hidden on the Mac (⌘H there): its windows are only out of sight; keep them.
        guard !app.isHidden else { return }
        let entries = onScreen(app.processIdentifier)
        var changed = false
        var seen = Set<CGWindowID>()
        for entry in entries {
            seen.insert(entry.id)
            if var window = tracked[entry.id] {
                if window.minimized {
                    window.minimized = false
                    changed = true
                }
                if window.frame != entry.frame {
                    let resized = window.frame.size != entry.frame.size
                    window.frame = entry.frame
                    changed = true
                    if resized, let stream = window.stream {
                        stream.updateConfiguration(configuration(entry.frame.size, scale: window.scale), completionHandler: nil)
                        setBitrate(entry.id, size: entry.frame.size)
                    }
                    if resized {
                        window.buttonsDue = true
                        window.buttonTries = 0
                    }
                }
                if window.title != entry.title || window.layer != entry.layer {
                    window.title = entry.title
                    window.layer = entry.layer
                    changed = true
                }
                tracked[entry.id] = window
                if window.stream == nil { needCapture.insert(entry.id) }
            } else {
                tracked[entry.id] = Tracked(frame: entry.frame, layer: entry.layer, title: entry.title)
                needCapture.insert(entry.id)
                changed = true
            }
        }
        for (id, window) in tracked where !seen.contains(id) {
            if window.minimized {
                // Closed while minimized?
                if ticks % 30 == 0, axWindow(id, refresh: true) == nil {
                    tracked[id] = nil
                    changed = true
                }
                continue
            }
            stopCapture(id)
            if window.layer == 0, isMinimized(id) {
                tracked[id]?.minimized = true
            } else {
                tracked[id] = nil
                axWindows[id] = nil
            }
            changed = true
        }
        if ticks % 30 == 0 {
            // Once a second: buttons turn off while a sheet or alert is up.
            for (id, window) in tracked where window.layer == 0 && !window.minimized && !window.buttonsDue {
                tracked[id]?.buttonsDue = true
                tracked[id]?.buttonTries = 13
            }
        }
        if ticks % 3 == 0, lookUpButtons() { changed = true }
        let minimized = tracked.filter { $0.value.minimized }.map(\.key).sorted()
        let newOrder = entries.map(\.id) + minimized
        if newOrder != order {
            order = newOrder
            changed = true
        }
        needCapture = needCapture.filter { tracked[$0] != nil && tracked[$0]?.minimized == false }
        if !needCapture.isEmpty { startCaptures() }
        reportDisplay()
        if changed { reportWindows() }
        if tracked.isEmpty {
            let since = emptySince ?? Date()
            emptySince = since
            let wait: TimeInterval = hadWindows ? 1.5 : 30
            if !closedSent, Date().timeIntervalSince(since) > wait {
                closedSent = true
                writer.json(["closed": true])
            }
        } else {
            emptySince = nil
            hadWindows = true
            closedSent = false
        }
    }

    private func reportWindows() {
        let list: [[String: Any]] = order.compactMap { id in
            guard let window = tracked[id] else { return nil }
            var item: [String: Any] = [
                "id": id, "x": window.frame.minX, "y": window.frame.minY,
                "w": window.frame.width, "h": window.frame.height, "layer": window.layer,
                "scale": window.scale, "radius": (window.radius * 10).rounded() / 10,
            ]
            if !window.title.isEmpty { item["title"] = window.title }
            if window.minimized { item["min"] = true }
            if let content = window.content {
                item["content"] = ["x": content.minX, "y": content.minY, "w": content.width, "h": content.height]
            }
            if let buttons = window.buttons, !buttons.isEmpty {
                item["buttons"] = buttons.map { button -> [String: Any] in
                    ["k": button.kind, "x": button.rect.minX, "y": button.rect.minY, "w": button.rect.width,
                     "h": button.rect.height, "on": button.enabled]
                }
            }
            return item
        }
        guard let data = try? JSONSerialization.data(withJSONObject: ["windows": list], options: [.sortedKeys]),
              data != lastWindows else { return }
        lastWindows = data
        writer.send(1, data)
    }

    /// The title bar buttons of ordinary windows, through Accessibility; a window there may not
    /// be known to Accessibility yet, so a few more tries follow. True when any changed.
    private func lookUpButtons() -> Bool {
        var changed = false
        for (id, window) in tracked where window.layer == 0 && !window.minimized && window.buttonsDue {
            guard window.buttonTries < 15 else {
                tracked[id]?.buttonsDue = false
                continue
            }
            tracked[id]?.buttonTries += 1
            guard let buttons = buttons(of: id, frame: window.frame) else { continue }
            tracked[id]?.buttonsDue = false
            if buttons != window.buttons {
                tracked[id]?.buttons = buttons
                setErase(id, buttons)
                changed = true
            }
        }
        return changed
    }

    private func buttons(of id: CGWindowID, frame: CGRect) -> [Button]? {
        guard AXIsProcessTrusted(), let window = axWindow(id) ?? axWindow(id, refresh: true) else { return nil }
        var result: [Button] = []
        for (kind, attribute) in [("close", kAXCloseButtonAttribute), ("min", kAXMinimizeButtonAttribute),
                                  ("zoom", kAXZoomButtonAttribute)] {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(window, attribute as CFString, &value) == .success, let value,
                  CFGetTypeID(value) == AXUIElementGetTypeID() else { continue }
            let button = value as! AXUIElement
            var position: CFTypeRef?
            var size: CFTypeRef?
            var point = CGPoint.zero
            var extent = CGSize.zero
            guard AXUIElementCopyAttributeValue(button, kAXPositionAttribute as CFString, &position) == .success,
                  AXUIElementCopyAttributeValue(button, kAXSizeAttribute as CFString, &size) == .success,
                  let position, let size,
                  AXValueGetValue(position as! AXValue, .cgPoint, &point),
                  AXValueGetValue(size as! AXValue, .cgSize, &extent), extent.width > 0, extent.height > 0 else { continue }
            let rect = CGRect(x: point.x - frame.minX, y: point.y - frame.minY, width: extent.width, height: extent.height)
            guard rect.minX >= 0, rect.minY >= 0, rect.maxX <= frame.width, rect.maxY <= frame.height else { continue }
            var enabled: CFTypeRef?
            AXUIElementCopyAttributeValue(button, kAXEnabledAttribute as CFString, &enabled)
            result.append(Button(kind: kind, rect: rect, enabled: (enabled as? Bool) ?? true))
        }
        return result
    }

    /// The spot of the share badge: the buttons and a little around them.
    private func setErase(_ id: CGWindowID, _ buttons: [Button]) {
        let union = buttons.map(\.rect).reduce(CGRect.null) { $0.union($1) }
        let rect: CGRect? = union.isNull ? nil : union.insetBy(dx: -3, dy: -3)
        captureQueue.async { [self] in
            for capture in captures.values where capture.id == id { capture.erase = rect }
        }
    }

    /// The usable area of the screen the program's front window is on.
    private func reportDisplay() {
        let front = order.compactMap { tracked[$0] }.first { $0.layer == 0 && !$0.minimized }
        guard let primary = NSScreen.screens.first else { return }
        let height = primary.frame.height
        var screen = NSScreen.main ?? primary
        if let front {
            let center = CGPoint(x: front.frame.midX, y: height - front.frame.midY)
            screen = NSScreen.screens.first { $0.frame.contains(center) } ?? screen
        }
        let visible = screen.visibleFrame
        let rect = CGRect(x: visible.minX, y: height - visible.maxY, width: visible.width, height: visible.height)
        guard rect != lastDisplay else { return }
        lastDisplay = rect
        writer.json(["display": ["x": rect.minX, "y": rect.minY, "w": rect.width, "h": rect.height]])
    }

    // MARK: Capture

    private func configuration(_ size: CGSize, scale: Double) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = max(2, Int((size.width * scale).rounded())) & ~1
        config.height = max(2, Int((size.height * scale).rounded())) & ~1
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.colorSpaceName = CGColorSpace.sRGB
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        config.showsCursor = false
        config.queueDepth = 5
        config.ignoreShadowsSingleWindow = true
        config.shouldBeOpaque = false
        config.includeChildWindows = false
        return config
    }

    /// Bits per second for a window this big: the full rate from about a laptop screen up.
    private func rate(for size: CGSize) -> Int {
        let share = min(1, size.width * size.height / (1500 * 950))
        return max(1_000_000, Int(Double(bitrate) * share))
    }

    private func setBitrate(_ id: CGWindowID, size: CGSize) {
        let rate = rate(for: size)
        captureQueue.async { [self] in
            for capture in captures.values where capture.id == id {
                capture.bitrate = rate
                if let encoder = capture.encoder {
                    VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_AverageBitRate, value: rate as CFNumber)
                }
            }
        }
    }

    private func startCaptures() {
        guard !fetching else { return }
        fetching = true
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, error in
            DispatchQueue.main.async { self?.began(content, error) }
        }
    }

    private func began(_ content: SCShareableContent?, _ error: Error?) {
        fetching = false
        guard let content else {
            if !captureError {
                captureError = true
                writer.json(["error": "capture: \(error?.localizedDescription ?? "no content")"])
            }
            return
        }
        for id in needCapture {
            guard let window = tracked[id], window.stream == nil, !window.minimized,
                  let shareable = content.windows.first(where: { $0.windowID == id }) else { continue }
            let filter = SCContentFilter(desktopIndependentWindow: shareable)
            let scale = Double(filter.pointPixelScale)
            let stream = SCStream(filter: filter, configuration: configuration(window.frame.size, scale: scale),
                                  delegate: self)
            do {
                try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
            } catch {
                continue
            }
            let capture = WindowCapture(id: id, scale: scale, bitrate: rate(for: window.frame.size))
            if let buttons = window.buttons {
                let union = buttons.map(\.rect).reduce(CGRect.null) { $0.union($1) }
                if !union.isNull { capture.erase = union.insetBy(dx: -3, dy: -3) }
            }
            captureQueue.sync { captures[ObjectIdentifier(stream)] = capture }
            tracked[id]?.stream = stream
            tracked[id]?.scale = scale
            needCapture.remove(id)
            stream.startCapture { [weak self] error in
                guard let error else { return }
                DispatchQueue.main.async {
                    guard let self, !self.captureError else { return }
                    self.captureError = true
                    self.writer.json(["error": "capture: \(error.localizedDescription)"])
                }
            }
        }
        reportWindows()
    }

    private func stopCapture(_ id: CGWindowID) {
        guard let stream = tracked[id]?.stream else { return }
        tracked[id]?.stream = nil
        stream.stopCapture(completionHandler: nil)
        let key = ObjectIdentifier(stream)
        captureQueue.async { [self] in
            if let encoder = captures[key]?.encoder { VTCompressionSessionInvalidate(encoder) }
            captures[key] = nil
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let id = self.tracked.first(where: { $0.value.stream === stream })?.key else { return }
            self.stopCapture(id)
            self.needCapture.insert(id)
        }
    }

    // MARK: Encoding

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid, let capture = captures[ObjectIdentifier(stream)],
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let width = CVPixelBufferGetWidth(pixels)
        let height = CVPixelBufferGetHeight(pixels)
        if capture.encoder == nil || capture.size != (width, height) {
            makeEncoder(capture, width: width, height: height)
            capture.forceKey = true
            capture.shapeFrames = 10
        }
        if capture.shapeFrames > 0 {
            capture.shapeFrames -= 1
            measureShape(pixels, capture)
        }
        guard let encoder = capture.encoder else { return }
        if let erase = capture.erase { Self.paint(pixels, over: erase, scale: capture.scale) }
        if Self.unchanged(pixels, capture), !capture.forceKey { return }
        if writer.backlog > writer.limit {
            capture.dropping = true
            capture.forceKey = true
            return
        }
        var properties: CFDictionary?
        if capture.forceKey {
            properties = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary
            capture.forceKey = false
        }
        let time = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        VTCompressionSessionEncodeFrame(encoder, imageBuffer: pixels, presentationTimeStamp: time, duration: .invalid,
                                        frameProperties: properties, infoFlagsOut: nil) { [weak self] status, _, sample in
            guard status == noErr, let sample, let self else { return }
            self.captureQueue.async { self.emit(sample, capture) }
        }
    }

    /// Whether the picture equals the last one encoded; remembers it when it does not. A dropped
    /// picture sets `forceKey`, so the next one is encoded whatever this says.
    static func unchanged(_ pixels: CVPixelBuffer, _ capture: WindowCapture) -> Bool {
        CVPixelBufferLockBaseAddress(pixels, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixels) else { return false }
        let height = CVPixelBufferGetHeight(pixels)
        let stride = CVPixelBufferGetBytesPerRow(pixels)
        let used = min(CVPixelBufferGetWidth(pixels) * 4, stride)
        let count = used * height
        guard count > 0 else { return false }
        if capture.previous.count == count {
            let same = capture.previous.withUnsafeBytes { previous -> Bool in
                guard let old = previous.baseAddress else { return false }
                for row in 0..<height where memcmp(base + row * stride, old + row * used, used) != 0 { return false }
                return true
            }
            if same { return true }
        } else {
            capture.previous = [UInt8](repeating: 0, count: count)
        }
        capture.previous.withUnsafeMutableBytes { previous in
            guard let copy = previous.baseAddress else { return }
            for row in 0..<height { memcpy(copy + row * used, base + row * stride, used) }
        }
        return false
    }

    /// The opaque part and its corners, reported when they change.
    private func measureShape(_ pixels: CVPixelBuffer, _ capture: WindowCapture) {
        guard let shape = Self.shape(pixels) else { return }
        if let known = capture.shape, known.0 == shape.0, abs(known.1 - shape.1) < 1 { return }
        capture.shape = shape
        let scale = max(capture.scale, 1)
        let width = Double(CVPixelBufferGetWidth(pixels))
        let height = Double(CVPixelBufferGetHeight(pixels))
        let rect = shape.0
        let whole = rect.minX <= scale && rect.minY <= scale && rect.maxX >= width - scale && rect.maxY >= height - scale
        let content: CGRect? = whole ? nil : CGRect(x: rect.minX / scale, y: rect.minY / scale,
                                                     width: rect.width / scale, height: rect.height / scale)
        let radius = shape.1 / scale
        let id = capture.id
        DispatchQueue.main.async { [weak self] in
            guard let self, var window = self.tracked[id] else { return }
            guard abs(window.radius - radius) > 0.5 || window.content != content else { return }
            window.radius = radius
            window.content = content
            self.tracked[id] = window
            self.reportWindows()
        }
    }

    /// The window's opaque part (pixels) and its rounded corners: windows such as menus keep
    /// transparent room around them for their shadow, and H.264 has no transparency. The first
    /// opaque pixel on the diagonal of a corner of radius r sits at r(1 - 1/√2).
    private static func shape(_ pixels: CVPixelBuffer) -> (CGRect, Double)? {
        guard CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(pixels, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixels)?.assumingMemoryBound(to: UInt8.self) else { return nil }
        let stride = CVPixelBufferGetBytesPerRow(pixels)
        let width = CVPixelBufferGetWidth(pixels)
        let height = CVPixelBufferGetHeight(pixels)
        func opaque(_ x: Int, _ y: Int) -> Bool { base[y * stride + x * 4 + 3] >= 128 }
        func rowHasOpaque(_ y: Int) -> Bool { (0..<width).contains { opaque($0, y) } }
        guard let top = (0..<height).first(where: rowHasOpaque),
              let bottom = (top..<height).reversed().first(where: rowHasOpaque) else { return nil }
        let middle = (top + bottom) / 2
        guard let left = (0..<width).first(where: { opaque($0, middle) }),
              let right = (left..<width).reversed().first(where: { opaque($0, middle) }) else { return nil }
        var radius = 0.0
        let limit = min(right - left, bottom - top) / 2
        for index in 0..<max(limit, 0) where opaque(left + index, top + index) {
            radius = Double(index) / (1 - 1 / 2.0.squareRoot())
            break
        }
        return (CGRect(x: left, y: top, width: right - left + 1, height: bottom - top + 1), radius)
    }

    /// Covers `rect` (points) with the title bar just right of it, row by row, so the badge goes and
    /// gradients stay.
    private static func paint(_ pixels: CVPixelBuffer, over rect: CGRect, scale: Double) {
        guard CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(pixels, []) == kCVReturnSuccess else { return }
        defer { CVPixelBufferUnlockBaseAddress(pixels, []) }
        guard let base = CVPixelBufferGetBaseAddress(pixels)?.assumingMemoryBound(to: UInt32.self) else { return }
        let width = CVPixelBufferGetWidth(pixels)
        let height = CVPixelBufferGetHeight(pixels)
        let stride = CVPixelBufferGetBytesPerRow(pixels) / 4
        let left = max(0, Int((rect.minX * scale).rounded(.down)))
        let right = min(width - 2, Int((rect.maxX * scale).rounded(.up)))
        let top = max(0, Int((rect.minY * scale).rounded(.down)))
        let bottom = min(height, Int((rect.maxY * scale).rounded(.up)))
        guard left < right, top < bottom else { return }
        for y in top..<bottom {
            let row = base + y * stride
            let fill = row[right + 1]
            for x in left...right { row[x] = fill }
        }
    }

    private func makeEncoder(_ capture: WindowCapture, width: Int, height: Int) {
        if let encoder = capture.encoder { VTCompressionSessionInvalidate(encoder) }
        capture.encoder = nil
        let specification = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary
        var session: VTCompressionSession?
        guard VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height),
                                         codecType: kCMVideoCodecType_H264, encoderSpecification: specification,
                                         imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil,
                                         refcon: nil, compressionSessionOut: &session) == noErr, let session else {
            writer.json(["error": "encoder"])
            return
        }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel,
                             value: kVTProfileLevel_H264_ConstrainedHigh_AutoLevel)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: capture.bitrate as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 600 as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ColorPrimaries,
                             value: kCVImageBufferColorPrimaries_ITU_R_709_2)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_TransferFunction,
                             value: kCVImageBufferTransferFunction_ITU_R_709_2)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_YCbCrMatrix,
                             value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)
        VTCompressionSessionPrepareToEncodeFrames(session)
        capture.encoder = session
        capture.size = (width, height)
    }

    private func emit(_ sample: CMSampleBuffer, _ capture: WindowCapture) {
        guard captures.values.contains(where: { $0 === capture }) else { return }
        let notSync = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]])?
            .first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false
        let key = !notSync
        if capture.dropping {
            guard key else { return }
            capture.dropping = false
        }
        var id = capture.id.bigEndian
        if key, let format = CMSampleBufferGetFormatDescription(sample) {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0, parameterSetPointerOut: nil,
                                                               parameterSetSizeOut: nil, parameterSetCountOut: &count,
                                                               nalUnitHeaderLengthOut: nil)
            var sets = Data()
            withUnsafeBytes(of: &id) { sets.append(contentsOf: $0) }
            var be16 = UInt16(count).bigEndian
            withUnsafeBytes(of: &be16) { sets.append(contentsOf: $0) }
            for index in 0..<count {
                var pointer: UnsafePointer<UInt8>?
                var size = 0
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                                                                   parameterSetSizeOut: &size, parameterSetCountOut: nil,
                                                                   nalUnitHeaderLengthOut: nil)
                guard let pointer else { continue }
                var length = UInt16(size).bigEndian
                withUnsafeBytes(of: &length) { sets.append(contentsOf: $0) }
                sets.append(pointer, count: size)
            }
            writer.send(2, sets)
        }
        guard let block = CMSampleBufferGetDataBuffer(sample) else { return }
        var length = 0
        var pointer: UnsafeMutablePointer<CChar>?
        guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length,
                                          dataPointerOut: &pointer) == noErr, let pointer else { return }
        var payload = Data()
        withUnsafeBytes(of: &id) { payload.append(contentsOf: $0) }
        payload.append(key ? 1 : 0)
        var micros = UInt64(max(0, CMSampleBufferGetPresentationTimeStamp(sample).seconds * 1_000_000)).bigEndian
        withUnsafeBytes(of: &micros) { payload.append(contentsOf: $0) }
        payload.append(UnsafeRawPointer(pointer).assumingMemoryBound(to: UInt8.self), count: length)
        writer.send(3, payload)
    }

    // MARK: The pointer

    /// The pointer's shape, sent when it changes (an I-beam over text, a hand over a link).
    private func followCursor() {
        guard !ended, let cursor = NSCursor.currentSystem else { return }
        let image = cursor.image
        let size = image.size
        guard size.width > 0, size.height > 0, size.width <= 256, size.height <= 256 else { return }
        var hasher = Hasher()
        hasher.combine(cursor.hotSpot.x)
        hasher.combine(cursor.hotSpot.y)
        hasher.combine(size.width)
        hasher.combine(size.height)
        guard let small = Self.render(image, width: 16, height: 16) else { return }
        hasher.combine(small)
        let key = hasher.finalize()
        guard key != cursorKey else { return }
        cursorKey = key
        let width = Int(size.width * 2)
        let height = Int(size.height * 2)
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
                                            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return }
        bitmap.size = size
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        image.draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        guard let png = bitmap.representation(using: .png, properties: [:]) else { return }
        writer.json(["cursor": ["png": png.base64EncodedString(), "x": cursor.hotSpot.x, "y": cursor.hotSpot.y,
                                "w": size.width, "h": size.height]])
    }

    private static func render(_ image: NSImage, width: Int, height: Int) -> Data? {
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        let drawn = bytes.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
            image.draw(in: NSRect(x: 0, y: 0, width: width, height: height))
            NSGraphicsContext.restoreGraphicsState()
            return true
        }
        return drawn ? Data(bytes) : nil
    }

    // MARK: Input

    private func readInput() {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = read(0, &chunk, chunk.count)
            if count <= 0 {
                if count < 0, errno == EINTR { continue }
                // No more input: Soleil went away; the watched shell ends us too.
                return
            }
            buffer.append(contentsOf: chunk[0..<count])
            while let newline = buffer.firstIndex(of: 0x0A) {
                let line = buffer[buffer.startIndex..<newline]
                buffer.removeSubrange(buffer.startIndex...newline)
                guard line.count < 65536,
                      let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
                DispatchQueue.main.async { [unowned self] in self.handle(object) }
            }
        }
    }

    private static func number(_ object: [String: Any], _ key: String) -> Double? {
        guard let value = (object[key] as? NSNumber)?.doubleValue, value.isFinite else { return nil }
        return value
    }

    private func point(_ object: [String: Any]) -> CGPoint {
        CGPoint(x: Self.number(object, "x") ?? 0, y: Self.number(object, "y") ?? 0)
    }

    private func windowID(_ object: [String: Any]) -> CGWindowID? {
        (object["w"] as? NSNumber)?.uint32Value
    }

    private func appElement() -> AXUIElement? {
        guard let app else { return nil }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.5)
        return element
    }

    /// The accessibility element of window `id`.
    private func axWindow(_ id: CGWindowID, refresh: Bool = false) -> AXUIElement? {
        if !refresh, let window = axWindows[id] { return window }
        guard AXIsProcessTrusted(), let element = appElement() else { return nil }
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return nil }
        axWindows = [:]
        for window in windows {
            var number: CGWindowID = 0
            if axWindowNumber(window, &number) == .success, number != 0 { axWindows[number] = window }
        }
        return axWindows[id]
    }

    private func isMinimized(_ id: CGWindowID) -> Bool {
        guard let window = axWindow(id, refresh: true) else { return false }
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(window, kAXMinimizedAttribute as CFString, &value) == .success
            && (value as? Bool) == true
    }

    /// Clicks and keys land on whatever is in front on the Mac: the program is made frontmost
    /// and the window raised first (Accessibility; `activate()` from a background agent is
    /// ignored since macOS 14). Menus and other popups are left alone, since that would close
    /// them. True when something changed, so input waits for it.
    private func bringForward(_ id: CGWindowID?) -> Bool {
        guard let app, AXIsProcessTrusted(), let element = appElement() else { return false }
        if let id, let window = tracked[id], window.layer != 0 { return false }
        var changed = false
        if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
            AXUIElementSetAttributeValue(element, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            changed = true
        }
        if let id, focusedWindow(element) != id, let window = axWindow(id) {
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
            changed = true
        }
        return changed
    }

    /// The program's focused window there (not a helper window drawn over it).
    private func focusedWindow(_ element: AXUIElement) -> CGWindowID? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXFocusedWindowAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        var number: CGWindowID = 0
        return axWindowNumber(value as! AXUIElement, &number) == .success ? number : nil
    }

    /// Input in arrival order; after bringing something forward the rest waits briefly.
    private var queued: [() -> Void] = []
    private var holding = false

    private func deliver(_ work: @escaping () -> Void) {
        if holding { queued.append(work) } else { work() }
    }

    private func hold() {
        holding = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [self] in
            holding = false
            while !holding, !queued.isEmpty { queued.removeFirst()() }
        }
    }

    /// Moves (and resizes) a window where Soleil's copy of it went.
    private func place(_ id: CGWindowID, _ object: [String: Any]) {
        guard AXIsProcessTrusted(), let window = axWindow(id),
              let x = Self.number(object, "x"), let y = Self.number(object, "y") else { return }
        if let width = Self.number(object, "width"), let height = Self.number(object, "height"),
           width >= 40, height >= 30 {
            var size = CGSize(width: width, height: height)
            if let value = AXValueCreate(.cgSize, &size) {
                AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, value)
            }
        }
        var origin = CGPoint(x: x, y: y)
        if let value = AXValueCreate(.cgPoint, &origin) {
            AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, value)
        }
    }

    private func handle(_ object: [String: Any]) {
        switch object["t"] as? String {
        case "m":
            let kind = object["k"] as? String ?? "move"
            if kind == "down", bringForward(windowID(object)) { hold() }
            deliver { [self] in mouse(object, kind: kind) }
        case "w":
            deliver { [self] in scroll(object) }
        case "k":
            guard let code = (object["c"] as? NSNumber)?.uint16Value else { return }
            let down = (object["d"] as? NSNumber)?.boolValue ?? true
            if down {
                InputSource.useKeyboardLayout()
                if bringForward(nil) { hold() }
            }
            deliver { [self] in key(code, down: down, flags: (object["f"] as? NSNumber)?.uint64Value ?? 0) }
        case "s":
            guard let text = object["s"] as? String, !text.isEmpty else { return }
            InputSource.useKeyboardLayout()
            if bringForward(nil) { hold() }
            deliver { [self] in type(text) }
        case "kf":
            let id = windowID(object)
            captureQueue.async { [self] in
                for capture in captures.values where id == nil || capture.id == id { capture.forceKey = true }
            }
        case "focus":
            if let id = windowID(object), bringForward(id) { hold() }
        case "place":
            if let id = windowID(object) { deliver { [self] in place(id, object) } }
        case "restore":
            guard let id = windowID(object), AXIsProcessTrusted(), let window = axWindow(id) else { return }
            AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            if bringForward(id) { hold() }
        case "btn":
            guard let id = windowID(object), AXIsProcessTrusted() else { return }
            let kind = object["k"] as? String
            if kind == "close", bringForward(id) { hold() }
            deliver { [self] in
                guard let window = axWindow(id) else { return }
                switch kind {
                case "close":
                    var button: CFTypeRef?
                    guard AXUIElementCopyAttributeValue(window, kAXCloseButtonAttribute as CFString, &button) == .success,
                          let button, CFGetTypeID(button) == AXUIElementGetTypeID() else { return }
                    AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString)
                case "min":
                    AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
                default:
                    break
                }
            }
        default:
            break
        }
    }

    private func mouse(_ object: [String: Any], kind: String) {
        let button = (object["b"] as? NSNumber)?.intValue ?? 0
        let type: CGEventType
        let mouseButton: CGMouseButton = button == 1 ? .right : (button == 2 ? .center : .left)
        switch (kind, button) {
        case ("down", 0): type = .leftMouseDown
        case ("up", 0): type = .leftMouseUp
        case ("drag", 0): type = .leftMouseDragged
        case ("down", 1): type = .rightMouseDown
        case ("up", 1): type = .rightMouseUp
        case ("drag", 1): type = .rightMouseDragged
        case ("down", _): type = .otherMouseDown
        case ("up", _): type = .otherMouseUp
        case ("drag", _): type = .otherMouseDragged
        default: type = .mouseMoved
        }
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point(object),
                                  mouseButton: mouseButton) else { return }
        event.flags = CGEventFlags(rawValue: (object["f"] as? NSNumber)?.uint64Value ?? 0)
        if kind == "down" || kind == "up" {
            event.setIntegerValueField(.mouseEventClickState, value: Int64((object["c"] as? NSNumber)?.intValue ?? 1))
        }
        if button == 2 { event.setIntegerValueField(.mouseEventButtonNumber, value: 2) }
        event.post(tap: .cghidEventTap)
    }

    private func scroll(_ object: [String: Any]) {
        let pixels = (object["p"] as? NSNumber)?.boolValue ?? true
        let dx = Int32((Self.number(object, "dx") ?? 0).rounded())
        let dy = Int32((Self.number(object, "dy") ?? 0).rounded())
        guard dx != 0 || dy != 0,
              let event = CGEvent(scrollWheelEvent2Source: source, units: pixels ? .pixel : .line,
                                  wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { return }
        event.location = point(object)
        if pixels { event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1) }
        event.post(tap: .cghidEventTap)
    }

    /// Keys and text go to the program itself, so nothing typed reaches another one when it
    /// could not be brought forward.
    private func key(_ code: UInt16, down: Bool, flags: UInt64) {
        guard let app, let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
        event.flags = CGEventFlags(rawValue: flags)
        event.postToPid(app.processIdentifier)
    }

    private func type(_ text: String) {
        guard let app else { return }
        let units = Array(text.utf16)
        var index = 0
        while index < units.count {
            let end = min(index + 20, units.count)
            var slice = Array(units[index..<end])
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                event.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                event.postToPid(app.processIdentifier)
            }
            index = end
        }
    }
}

/// Text arrives already composed by the input method of the Mac running Soleil. An input method
/// selected here would take the keys and text again (pinyin would start composing on "a"), so
/// the first key switches this Mac to its ASCII keyboard layout; the previous source comes back
/// when the agent ends.
enum InputSource {
    nonisolated(unsafe) private static var previous: TISInputSource?

    static func useKeyboardLayout() {
        guard previous == nil,
              let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let layout = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(),
              !CFEqual(current, layout) else { return }
        guard TISSelectInputSource(layout) == noErr else { return }
        previous = current
        atexit { InputSource.restore() }
    }

    static func restore() {
        guard let previous else { return }
        Self.previous = nil
        TISSelectInputSource(previous)
    }
}
