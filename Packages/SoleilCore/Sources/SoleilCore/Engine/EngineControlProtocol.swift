import Foundation

public enum EngineHotkey: String, Codable, Equatable, Sendable {
    case mark, hud, cad
    /// From the session's menu bar: bring the app's settings or its device list to the front.
    case settings, devices
    case sessionNext = "session-next"
    case sessionPrevious = "session-previous"
    case session1 = "session-1"
    case session2 = "session-2"
    case session3 = "session-3"
    case session4 = "session-4"
    case session5 = "session-5"
    case session6 = "session-6"
    case session7 = "session-7"
    case session8 = "session-8"
    case session9 = "session-9"
    /// From the session's menu bar: share this desktop with AI clients over MCP, or stop.
    case aiShare = "ai-share"
    /// Share this desktop and allow AI clients to operate it (after the user approves a client).
    case aiControl = "ai-control"
    /// ⌃⌥⌘. or the session menu: stop AI input now.
    case aiStop = "ai-stop"

    public var sessionNumber: Int? {
        guard rawValue.hasPrefix("session-") else { return nil }
        return Int(rawValue.dropFirst("session-".count))
    }
}

public enum EngineFullscreenAction: Equatable, Sendable {
    case on, off, toggle
}

public struct RemoteAppTrayGroup: Equatable, Encodable, Sendable {
    public let key: String
    public let name: String
    public let iconPath: String?
    public let windows: [UInt32]

    public init(key: String, name: String, iconPath: String?, windows: [UInt32]) {
        self.key = key
        self.name = name
        self.iconPath = iconPath
        self.windows = windows
    }
}

public enum EngineControlCommand: Equatable, Sendable {
    case ctrlAltDel
    case typeText(String)
    case fullscreen(EngineFullscreenAction)
    case screenshot(path: String)
    /// MCP: like `screenshot`, but refused while the server output is paused and answered
    /// with the frame's size and layout generation (`EngineControlReply.capture`).
    case capture(path: String)
    /// MCP control: AI input may run under this grant (a new grant cancels the old one).
    case aiGrant(UInt64)
    /// MCP control: stop AI input now and release what it holds. Never queued behind input.
    case aiRevoke
    /// MCP control: input events in desktop pixels, sent in order under `grant`; refused with
    /// `stale-layout` when the desktop buffer is no longer `layout`.
    case aiInput(grant: UInt64, layout: UInt64?, events: [AIInputEvent])
    case disconnect
    case statsInterval(milliseconds: Int)
    case pixelAlign
    case keyboardMode(KeyboardMode)
    /// Opens another program in a running RemoteApp session (RAIL Client Execute).
    case railDockManaged(Bool)
    case railTrayGroups([RemoteAppTrayGroup])
    case railActivateApp(group: String, window: UInt32, proxyPID: Int32, deadlineNS: UInt64)
    case railActivateWindow(window: UInt32, proxyPID: Int32, deadlineNS: UInt64)
    case railExec(program: String, arguments: String, workingDirectory: String)
    /// Lends the RemoteApp session a private folder of the control directory as
    /// `\\tsclient\<name>` (`RemoteAppScan`), and takes it back.
    case driveAdd(name: String, path: String)
    case driveRemove(name: String)
    /// The remote windows a crop-mode session shows (`MacWindows`), replacing the last list.
    case cropWindows(placement: CropPlacement, title: String, windows: [CropWindow])
    /// §4: stops a paste of remote clipboard files (`ClipTransfer.job`).
    case cancelClipTransfer(job: UInt32)
}

/// The encoded request may contain private text and must stay off all logs.
public struct EngineControlRequest: Encodable, Sendable {
    public let id: UInt64
    public let command: EngineControlCommand

    public init(id: UInt64, command: EngineControlCommand) {
        self.id = id
        self.command = command
    }

    enum CodingKeys: String, CodingKey {
        case groups
        case id, cmd, text, on, path, intervalMs, mode, program, args, workdir, name
        case x, y, scale, title, windows, group, window, pid, deadlineNS, job
        case grant, layout, events
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        switch command {
        case .ctrlAltDel:
            try values.encode("ctrl-alt-del", forKey: .cmd)
        case .typeText(let text):
            try values.encode("type-text", forKey: .cmd)
            try values.encode(text, forKey: .text)
        case .fullscreen(let action):
            try values.encode("fullscreen", forKey: .cmd)
            if action == .toggle {
                try values.encode("toggle", forKey: .on)
            } else {
                try values.encode(action == .on, forKey: .on)
            }
        case .screenshot(let path):
            try values.encode("screenshot", forKey: .cmd)
            try values.encode(path, forKey: .path)
        case .capture(let path):
            try values.encode("capture", forKey: .cmd)
            try values.encode(path, forKey: .path)
        case let .aiGrant(grant):
            try values.encode("ai-grant", forKey: .cmd)
            try values.encode(grant, forKey: .grant)
        case .aiRevoke:
            try values.encode("ai-revoke", forKey: .cmd)
        case let .aiInput(grant, layout, events):
            try values.encode("ai-input", forKey: .cmd)
            try values.encode(grant, forKey: .grant)
            try values.encodeIfPresent(layout, forKey: .layout)
            try values.encode(events, forKey: .events)
        case .disconnect:
            try values.encode("disconnect", forKey: .cmd)
        case .statsInterval(let milliseconds):
            try values.encode("stats-interval", forKey: .cmd)
            try values.encode(milliseconds, forKey: .intervalMs)
        case .pixelAlign:
            try values.encode("pixel-align", forKey: .cmd)
        case .keyboardMode(let mode):
            try values.encode("keyboard-mode", forKey: .cmd)
            try values.encode(mode, forKey: .mode)
        case let .railTrayGroups(groups):
            try values.encode("rail-tray-groups", forKey: .cmd)
            try values.encode(groups, forKey: .groups)
        case let .railDockManaged(on):
            try values.encode("rail-dock-managed", forKey: .cmd)
            try values.encode(on, forKey: .on)
        case let .railActivateApp(group, window, pid, deadline):
            try values.encode("rail-activate-app", forKey: .cmd)
            try values.encode(group, forKey: .group)
            try values.encode(window, forKey: .window)
            try values.encode(pid, forKey: .pid)
            try values.encode(deadline, forKey: .deadlineNS)
        case let .railActivateWindow(window, pid, deadline):
            try values.encode("rail-activate-window", forKey: .cmd)
            try values.encode(window, forKey: .window)
            try values.encode(pid, forKey: .pid)
            try values.encode(deadline, forKey: .deadlineNS)
        case let .railExec(program, arguments, workingDirectory):
            try values.encode("rail-exec", forKey: .cmd)
            try values.encode(program, forKey: .program)
            try values.encode(arguments, forKey: .args)
            try values.encode(workingDirectory, forKey: .workdir)
        case let .driveAdd(name, path):
            try values.encode("drive-add", forKey: .cmd)
            try values.encode(name, forKey: .name)
            try values.encode(path, forKey: .path)
        case let .driveRemove(name):
            try values.encode("drive-remove", forKey: .cmd)
            try values.encode(name, forKey: .name)
        case let .cropWindows(placement, title, windows):
            try values.encode("crop-windows", forKey: .cmd)
            try values.encode(placement.x, forKey: .x)
            try values.encode(placement.y, forKey: .y)
            try values.encode(placement.scale, forKey: .scale)
            try values.encode(title, forKey: .title)
            try values.encode(windows, forKey: .windows)
        case let .cancelClipTransfer(job):
            try values.encode("cancel-clip-transfer", forKey: .cmd)
            try values.encode(job, forKey: .job)
        }
    }
}

public struct EngineControlReply: Codable, Equatable, Sendable {
    public var id: UInt64
    public var ok: Bool
    public var error: String?
    /// `capture` only: the frame written, in remote pixels.
    public var width: Int?
    public var height: Int?
    /// `capture` only: the desktop buffer's generation (changes on resize and reconnect).
    public var layout: UInt64?
    /// `capture` only: paints into that buffer so far.
    public var frame: UInt64?
    /// `capture` only: how long the engine took to write the frame.
    public var ms: Int?
    /// `ai-input` / `ai-revoke`: input events sent.
    public var sent: Int?

    public init(id: UInt64, ok: Bool, error: String? = nil) {
        self.id = id
        self.ok = ok
        self.error = error
    }

    public var capture: EngineCapture? {
        guard ok, let width, let height, width > 0, height > 0, let layout else { return nil }
        return EngineCapture(width: width, height: height, layout: layout, frame: frame ?? 0,
                             engineMilliseconds: ms ?? 0)
    }
}

public struct EngineCapture: Equatable, Sendable {
    public let width: Int
    public let height: Int
    public let layout: UInt64
    public let frame: UInt64
    public let engineMilliseconds: Int

    public init(width: Int, height: Int, layout: UInt64, frame: UInt64, engineMilliseconds: Int) {
        self.width = width
        self.height = height
        self.layout = layout
        self.frame = frame
        self.engineMilliseconds = engineMilliseconds
    }
}

/// One AI input event for `ai-input`, in remote desktop pixels.
public enum AIInputEvent: Equatable, Sendable, Encodable {
    case move(x: Int, y: Int)
    case button(AIMouseButton, down: Bool, x: Int, y: Int)
    /// Positive `delta` scrolls up (or right when `horizontal`); 120 is one notch.
    case wheel(x: Int, y: Int, delta: Int, horizontal: Bool)
    /// An RDP scancode, 0x100 marking an extended key.
    case key(scancode: Int, down: Bool)
    case text(String)
    case wait(milliseconds: Int)

    enum CodingKeys: String, CodingKey { case t, x, y, b, down, delta, h, sc, s, ms }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .move(x, y):
            try values.encode("move", forKey: .t)
            try values.encode(x, forKey: .x)
            try values.encode(y, forKey: .y)
        case let .button(button, down, x, y):
            try values.encode("button", forKey: .t)
            try values.encode(button.rawValue, forKey: .b)
            try values.encode(down, forKey: .down)
            try values.encode(x, forKey: .x)
            try values.encode(y, forKey: .y)
        case let .wheel(x, y, delta, horizontal):
            try values.encode("wheel", forKey: .t)
            try values.encode(x, forKey: .x)
            try values.encode(y, forKey: .y)
            try values.encode(delta, forKey: .delta)
            try values.encode(horizontal, forKey: .h)
        case let .key(scancode, down):
            try values.encode("key", forKey: .t)
            try values.encode(scancode, forKey: .sc)
            try values.encode(down, forKey: .down)
        case let .text(text):
            try values.encode("text", forKey: .t)
            try values.encode(text, forKey: .s)
        case let .wait(milliseconds):
            try values.encode("wait", forKey: .t)
            try values.encode(milliseconds, forKey: .ms)
        }
    }
}

public enum AIMouseButton: String, Equatable, Sendable, CaseIterable {
    case left, right, middle
}
