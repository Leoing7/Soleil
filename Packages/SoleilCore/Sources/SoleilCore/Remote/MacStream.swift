import Foundation

/// Mac programs as windows of their own. Soleil installs its agent (`MacAgent/`,
/// `SoleilAgent.app`) on the Mac over SSH; the agent captures each window of the chosen program
/// on its own with ScreenCaptureKit, encodes them as H.264 and sends them on stdout, and posts
/// the mouse and keyboard input it reads on stdin. Nothing of other programs leaves the Mac, and
/// no RDP server is involved. The agent needs Screen Recording and Accessibility on that Mac,
/// allowed there once by its user.
public enum MacAgent {
    /// On the Mac, in the login user's home.
    static let folder = "$HOME/Library/Application Support/Soleil/Agent"
    static let app = folder + "/SoleilAgent.app"
    public static let bundleName = "SoleilAgent.app"

    /// The stream script's exit status when the agent is not installed.
    public static let missingStatus: Int32 = 64
    /// `open` could not start it.
    public static let launchFailedStatus: Int32 = 65

    /// Prints the installed agent's version; nothing when there is none.
    public static let versionScript = RemoteScript.posix("""
    P="\(app)/Contents/Info.plist"
    [ -f "$P" ] || exit 0
    /usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$P" 2>/dev/null
    exit 0
    """)

    /// Unpacks stdin's tar archive (`SoleilAgent.app` at its top) over the installed agent.
    public static let installScript = RemoteScript.posix("""
    F="\(folder)"
    /bin/mkdir -p "$F" || exit 1
    /bin/chmod 700 "$F"
    T=$(/usr/bin/mktemp -d "$F/.in.XXXXXX") || exit 1
    if /usr/bin/tar -xf - -C "$T" && [ -x "$T/\(bundleName)/Contents/MacOS/SoleilAgent" ]; then
      /bin/rm -rf "$F/\(bundleName)"
      /bin/mv "$T/\(bundleName)" "$F/\(bundleName)" || { /bin/rm -rf "$T"; exit 1; }
      /bin/rm -rf "$T"
      exit 0
    fi
    /bin/rm -rf "$T"
    exit 1
    """)

    /// Runs the agent once through LaunchServices (so macOS asks about it, not sshd) and prints its
    /// status line. `authorize` also shows both system prompts on that Mac's screen.
    static func once(_ mode: String) -> RemoteScript {
        .posix("""
        A="\(app)"
        [ -x "$A/Contents/MacOS/SoleilAgent" ] || exit \(missingStatus)
        F=$(/usr/bin/mktemp "${TMPDIR:-/tmp}/soleil-agent.XXXXXX") || exit 1
        /usr/bin/open -W -g -j -n -a "$A" --stdout "$F" --args \(mode) || { /bin/rm -f "$F"; exit \(launchFailedStatus); }
        /bin/cat "$F"
        /bin/rm -f "$F"
        exit 0
        """)
    }

    public static let statusScript = once("status")
    public static let authorizeScript = once("authorize")

    /// The agent's answer to `status` and `authorize`.
    public struct Status: Decodable, Equatable, Sendable {
        public var version: String
        /// Accessibility: input reaches the program.
        public var trusted: Bool
        /// Screen Recording: the picture can be captured.
        public var screen: Bool

        public init(version: String, trusted: Bool, screen: Bool) {
            self.version = version
            self.trusted = trusted
            self.screen = screen
        }

        public static func parse(_ output: Data) -> Status? {
            for line in String(decoding: output, as: UTF8.self).split(separator: "\n") {
                if let status = try? JSONDecoder().decode(Status.self, from: Data(line.utf8)) { return status }
            }
            return nil
        }
    }

    /// The stream: the agent started through LaunchServices with two fifos, ssh's stdin copied
    /// into one and the other copied to ssh's stdout. The agent ends with this shell; when the
    /// program quits it says so and Soleil closes the stream. Nil for an unusable identifier.
    public static func streamScript(bundleID: String, fps: Int = 60, kbps: Int = 8000) -> RemoteScript? {
        guard MacAppCatalog.isBundleID(bundleID) else { return nil }
        let fps = min(max(fps, 5), 120)
        let kbps = min(max(kbps, 300), 100_000)
        return .posix("""
        A="\(app)"
        [ -x "$A/Contents/MacOS/SoleilAgent" ] || exit \(missingStatus)
        D=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/soleil-stream.XXXXXX") || exit 1
        trap "/bin/rm -rf $D" EXIT
        /usr/bin/mkfifo -m 600 "$D/out" "$D/in" || exit 1
        /bin/cat "$D/out" &
        R=$!
        /usr/bin/open -g -j -n -a "$A" --stdout "$D/out" --stdin "$D/in" --args stream --watch $$ --fps \(fps) --kbps \(kbps) \(bundleID) || { kill $R; exit \(launchFailedStatus); }
        /bin/cat > "$D/in"
        kill $R 2>/dev/null
        wait 2>/dev/null
        exit 0
        """)
    }
}

/// What the agent's stream carries (see `MacAgent/Stream.swift`).
public enum MacStreamFrame: Equatable, Sendable {
    case meta(MacStreamMeta)
    /// H.264 SPS and PPS of one window, before every key frame of it.
    case parameterSets(window: UInt32, [Data])
    /// One AVCC picture (4-byte NAL lengths) of one window; `time` is the capture time in
    /// microseconds.
    case picture(window: UInt32, key: Bool, time: UInt64, data: Data)
}

/// A rectangle in the Mac's global points (top left of its main display).
public struct MacStreamRect: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double

    public init(x: Double, y: Double, w: Double, h: Double) {
        self.x = x
        self.y = y
        self.w = w
        self.h = h
    }
}

/// One window of the program, as the agent reports it.
public struct MacStreamWindow: Codable, Equatable, Sendable {
    public var id: UInt32
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double
    /// The Mac's window level: 0 for ordinary windows, 101 for menus, others for panels.
    public var layer: Int
    public var scale: Double?
    public var title: String?
    /// Its rounded corners, in points.
    public var radius: Double?
    /// Minimized into the Dock there.
    public var min: Bool?
    /// Its close, minimize and zoom buttons. While a window is captured macOS covers them with a
    /// "being shared" badge, so the agent paints that spot over and Soleil draws its own buttons.
    public var buttons: [MacStreamButton]?
    /// The opaque part, from the window's top left, when the window keeps transparent room around
    /// it (menus leave room for their shadow); `radius` is that part's.
    public var content: MacStreamRect?

    public init(id: UInt32, x: Double, y: Double, w: Double, h: Double, layer: Int = 0, scale: Double? = nil,
                title: String? = nil, radius: Double? = nil, min: Bool? = nil, buttons: [MacStreamButton]? = nil,
                content: MacStreamRect? = nil) {
        self.id = id
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.layer = layer
        self.scale = scale
        self.title = title
        self.radius = radius
        self.min = min
        self.buttons = buttons
        self.content = content
    }

    public var frame: MacStreamRect { MacStreamRect(x: x, y: y, w: w, h: h) }
}

/// One of a window's title bar buttons, in points from the window's top left.
public struct MacStreamButton: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case close, min, zoom
    }

    public var k: Kind
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double
    public var on: Bool

    public init(k: Kind, x: Double, y: Double, w: Double, h: Double, on: Bool = true) {
        self.k = k
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.on = on
    }
}

/// The pointer's shape on the Mac: a PNG at twice its size, the hot spot and size in points.
public struct MacStreamCursor: Codable, Equatable, Sendable {
    public var png: String
    public var x: Double
    public var y: Double
    public var w: Double
    public var h: Double
}

public struct MacStreamMeta: Decodable, Equatable, Sendable {
    /// The usable area of the Mac's screen with the program on it.
    public var display: MacStreamRect?
    /// Every window of the program, front to back.
    public var windows: [MacStreamWindow]?
    public var cursor: MacStreamCursor?
    /// The program has had no window for a while (`quit`: it is not running any more).
    public var closed: Bool?
    public var quit: Bool?
    public var error: String?

    public init(display: MacStreamRect? = nil, windows: [MacStreamWindow]? = nil, cursor: MacStreamCursor? = nil,
                closed: Bool? = nil, quit: Bool? = nil, error: String? = nil) {
        self.display = display
        self.windows = windows
        self.cursor = cursor
        self.closed = closed
        self.quit = quit
        self.error = error
    }
}

/// Where each of the program's windows goes on this Mac: the Mac's usable screen area is laid
/// over this one's, top left on top left, at the same size in points, so a window sits where it
/// sits there and Soleil's moves are the Mac's moves. Local coordinates are AppKit's (bottom
/// left of the main screen); `localTop` is the top of this Mac's usable area.
public struct MacStreamLayout: Equatable, Sendable {
    public var remote: MacStreamRect
    public var localLeft: Double
    public var localTop: Double

    public init(remote: MacStreamRect, localLeft: Double, localTop: Double) {
        self.remote = remote
        self.localLeft = localLeft
        self.localTop = localTop
    }

    /// A Mac point here (AppKit) as a point there (top left).
    public func remotePoint(x: Double, y: Double) -> (x: Double, y: Double) {
        (remote.x + (x - localLeft), remote.y + (localTop - y))
    }

    /// A window there as a frame here (AppKit: origin bottom left).
    public func localFrame(_ window: MacStreamRect) -> (x: Double, y: Double, w: Double, h: Double) {
        (localLeft + (window.x - remote.x), localTop - (window.y - remote.y) - window.h, window.w, window.h)
    }

    /// A frame here as the window's place there.
    public func remoteFrame(x: Double, y: Double, w: Double, h: Double) -> MacStreamRect {
        MacStreamRect(x: remote.x + (x - localLeft), y: remote.y + (localTop - (y + h)), w: w, h: h)
    }

    /// The window moved and shrunk, if needed, to lie inside `area` (a frame there).
    public static func fitted(_ window: MacStreamRect, inside area: MacStreamRect) -> MacStreamRect {
        let w = Swift.min(window.w, area.w)
        let h = Swift.min(window.h, area.h)
        let x = Swift.min(Swift.max(window.x, area.x), area.x + area.w - w)
        let y = Swift.min(Swift.max(window.y, area.y), area.y + area.h - h)
        return MacStreamRect(x: x, y: y, w: w, h: h)
    }

    /// Windows that sit inside another, bigger one of the program (sheets, small panels): shown
    /// attached to it, so they move with it. Maps each such window to the one it belongs to.
    public static func attachments(_ windows: [MacStreamWindow]) -> [UInt32: UInt32] {
        var result: [UInt32: UInt32] = [:]
        let normal = windows.filter { $0.layer == 0 && $0.min != true }
        for window in normal {
            let owner = normal.filter { other in
                other.id != window.id && other.w * other.h > window.w * window.h * 1.2
                    && window.x >= other.x - 1 && window.y >= other.y - 1
                    && window.x + window.w <= other.x + other.w + 1 && window.y + window.h <= other.y + other.h + 1
            }.min { $0.w * $0.h < $1.w * $1.h }
            if let owner { result[window.id] = owner.id }
        }
        // Never a chain: an attached window's owner is itself free.
        for (child, owner) in result { if let top = result[owner] { result[child] = top } }
        return result
    }
}

/// Cuts the agent's stdout into frames: "LR", a type byte, a big-endian UInt32 length, the payload.
public struct MacStreamParser: Sendable {
    public enum Failure: Error, Equatable {
        case badMagic
        case tooLarge
    }

    public static let maximumPayload = 32 << 20
    private var buffer = Data()

    public init() {}

    public mutating func feed(_ data: Data) throws(Failure) -> [MacStreamFrame] {
        buffer.append(data)
        var frames: [MacStreamFrame] = []
        while buffer.count >= 7 {
            let start = buffer.startIndex
            guard buffer[start] == 0x4C, buffer[start + 1] == 0x52 else { throw .badMagic }
            let type = buffer[start + 2]
            let length = buffer[(start + 3)..<(start + 7)].reduce(0) { $0 << 8 | Int($1) }
            guard length <= Self.maximumPayload else { throw .tooLarge }
            guard buffer.count >= 7 + length else { break }
            let payload = Data(buffer[(start + 7)..<(start + 7 + length)])
            buffer.removeSubrange(start..<(start + 7 + length))
            if let frame = Self.frame(type: type, payload: payload) { frames.append(frame) }
        }
        return frames
    }

    static func frame(type: UInt8, payload: Data) -> MacStreamFrame? {
        let bytes = [UInt8](payload)
        switch type {
        case 1:
            return (try? JSONDecoder().decode(MacStreamMeta.self, from: payload)).map { .meta($0) }
        case 2:
            guard bytes.count >= 6 else { return nil }
            let window = bytes[0..<4].reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
            var count = Int(bytes[4]) << 8 | Int(bytes[5])
            var index = 6
            var sets: [Data] = []
            while count > 0, index + 2 <= bytes.count {
                let length = Int(bytes[index]) << 8 | Int(bytes[index + 1])
                guard index + 2 + length <= bytes.count else { return nil }
                sets.append(Data(bytes[(index + 2)..<(index + 2 + length)]))
                index += 2 + length
                count -= 1
            }
            return count == 0 ? .parameterSets(window: window, sets) : nil
        case 3:
            guard bytes.count > 13 else { return nil }
            let window = bytes[0..<4].reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
            let time = bytes[5..<13].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            return .picture(window: window, key: bytes[4] & 1 == 1, time: time, data: Data(bytes[13...]))
        default:
            return nil
        }
    }
}

/// Input for the agent, one JSON line each; positions in the Mac's global points (top left).
public enum MacStreamInput: Equatable, Sendable {
    public enum Mouse: String, Sendable {
        case move, down, up, drag
    }

    /// `button`: 0 left, 1 right, 2 other. `flags`: CGEventFlags. `window`: the window it
    /// happened in here, which the agent brings forward on a click.
    case mouse(Mouse, button: Int, x: Double, y: Double, clicks: Int, flags: UInt64, window: UInt32?)
    case scroll(x: Double, y: Double, dx: Double, dy: Double, pixels: Bool)
    /// A Mac key code, as both ends are Macs.
    case key(code: UInt16, down: Bool, flags: UInt64)
    /// Text committed by the local input method.
    case text(String)
    case keyFrame(window: UInt32?)
    /// The program and this window to the front there.
    case focus(window: UInt32)
    /// The window was moved (and resized) here; the agent does the same there.
    case place(window: UInt32, x: Double, y: Double, width: Double?, height: Double?)
    case restore(window: UInt32)
    /// The window's close or minimize button was clicked here (zoom is a `place`).
    case button(window: UInt32, MacStreamButton.Kind)

    public var line: Data {
        var object: [String: Any]
        switch self {
        case let .mouse(kind, button, x, y, clicks, flags, window):
            object = ["t": "m", "k": kind.rawValue, "b": button, "x": Self.round(x), "y": Self.round(y), "c": clicks,
                      "f": flags]
            if let window { object["w"] = window }
        case let .scroll(x, y, dx, dy, pixels):
            object = ["t": "w", "x": Self.round(x), "y": Self.round(y), "dx": Self.round(dx), "dy": Self.round(dy),
                      "p": pixels ? 1 : 0]
        case let .key(code, down, flags):
            object = ["t": "k", "c": Int(code), "d": down ? 1 : 0, "f": flags]
        case let .text(text):
            object = ["t": "s", "s": text]
        case let .keyFrame(window):
            object = ["t": "kf"]
            if let window { object["w"] = window }
        case let .focus(window):
            object = ["t": "focus", "w": window]
        case let .place(window, x, y, width, height):
            object = ["t": "place", "w": window, "x": Self.round(x), "y": Self.round(y)]
            if let width, let height {
                object["width"] = Self.round(width)
                object["height"] = Self.round(height)
            }
        case let .restore(window):
            object = ["t": "restore", "w": window]
        case let .button(window, kind):
            object = ["t": "btn", "w": window, "k": kind.rawValue]
        }
        var data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
        data.append(0x0A)
        return data
    }

    private static func round(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return (value * 10).rounded() / 10
    }
}
