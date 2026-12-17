import Foundation

/// The input tools AI clients get once the user allows a session to be operated. Pointer tools
/// take coordinates in the pixels of one screenshot (`capture_id`); Soleil maps them to the
/// remote desktop and refuses them if the desktop changed size since.
public enum AIControlTools {
    public static let click = "click"
    public static let moveMouse = "move_mouse"
    public static let drag = "drag"
    public static let scroll = "scroll"
    public static let typeText = "type_text"
    public static let pressKeys = "press_keys"

    public static let names: Set<String> = [click, moveMouse, drag, scroll, typeText, pressKeys]
    public static let maximumTextLength = 2000

    // MARK: Keys

    /// RDP scancodes (set 1; 0x100 = extended) of a US layout. Letters and digits are keys, not
    /// characters: use `type_text` for text in any language.
    public static let keys: [String: Int] = {
        var map: [String: Int] = [
            "ctrl": 0x1D, "control": 0x1D, "alt": 0x38, "option": 0x38, "shift": 0x2A,
            "win": 0x15B, "meta": 0x15B, "cmd": 0x15B, "command": 0x15B, "super": 0x15B,
            "rctrl": 0x11D, "ralt": 0x138, "rshift": 0x36,
            "enter": 0x1C, "return": 0x1C, "esc": 0x01, "escape": 0x01, "backspace": 0x0E, "tab": 0x0F,
            "space": 0x39, "delete": 0x153, "del": 0x153, "insert": 0x152, "home": 0x147, "end": 0x14F,
            "pageup": 0x149, "pagedown": 0x151, "up": 0x148, "down": 0x150, "left": 0x14B, "right": 0x14D,
            "capslock": 0x3A, "printscreen": 0x137, "menu": 0x15D, "apps": 0x15D,
            "minus": 0x0C, "-": 0x0C, "equal": 0x0D, "=": 0x0D, "[": 0x1A, "]": 0x1B, ";": 0x27,
            "'": 0x28, "`": 0x29, "\\": 0x2B, ",": 0x33, "comma": 0x33, ".": 0x34, "period": 0x34,
            "/": 0x35, "slash": 0x35,
        ]
        for (index, code) in [0x3B, 0x3C, 0x3D, 0x3E, 0x3F, 0x40, 0x41, 0x42, 0x43, 0x44, 0x57, 0x58].enumerated() {
            map["f\(index + 1)"] = code
        }
        let rows: [(String, Int)] = [("qwertyuiop", 0x10), ("asdfghjkl", 0x1E), ("zxcvbnm", 0x2C)]
        for (letters, start) in rows {
            for (offset, letter) in letters.enumerated() { map[String(letter)] = start + offset }
        }
        for (offset, digit) in "1234567890".enumerated() { map[String(digit)] = 0x02 + offset }
        return map
    }()

    static let modifierKeys: [String: Int] = [
        "ctrl": 0x1D, "alt": 0x38, "shift": 0x2A, "win": 0x15B, "meta": 0x15B, "cmd": 0x15B,
    ]

    // MARK: Requests

    public struct Point: Equatable, Sendable {
        public let x: Int
        public let y: Int

        public init(x: Int, y: Int) {
            self.x = x
            self.y = y
        }
    }

    public enum Request: Equatable, Sendable {
        case click(captureID: String, at: Point, button: AIMouseButton, clicks: Int, modifiers: [String])
        case move(captureID: String, to: Point)
        case drag(captureID: String, from: Point, to: Point, button: AIMouseButton)
        case scroll(captureID: String, at: Point, down: Int, right: Int)
        case type(sessionID: String, text: String)
        case keys(sessionID: String, keys: [String], repeatCount: Int)

        public var captureID: String? {
            switch self {
            case let .click(id, _, _, _, _), let .move(id, _), let .drag(id, _, _, _), let .scroll(id, _, _, _): return id
            case .type, .keys: return nil
            }
        }
    }

    private static func failure(_ message: String) -> Result<Request, MCPToolResult> {
        .failure(.failure("invalid_argument", message))
    }

    private static func point(_ arguments: [String: MCPJSON], _ x: String = "x", _ y: String = "y") -> Point? {
        guard let px = arguments[x]?.intValue, let py = arguments[y]?.intValue else { return nil }
        return Point(x: px, y: py)
    }

    private static func captureID(_ arguments: [String: MCPJSON]) -> String? {
        guard let id = arguments["capture_id"]?.stringValue, id.hasPrefix("cap-"), id.count <= 40 else { return nil }
        return id
    }

    public static func parse(_ name: String, _ arguments: [String: MCPJSON]) -> Result<Request, MCPToolResult> {
        let button: AIMouseButton
        if let value = arguments["button"] {
            guard let parsed = value.stringValue.flatMap(AIMouseButton.init(rawValue:)) else {
                return failure("button must be left, right or middle.")
            }
            button = parsed
        } else {
            button = .left
        }
        switch name {
        case click, moveMouse, drag, scroll:
            guard let capture = captureID(arguments) else {
                return failure("capture_id from a screenshot is required: coordinates are pixels of that image.")
            }
            switch name {
            case click:
                guard let at = point(arguments) else { return failure("x and y must be integers.") }
                let clicks = arguments["clicks"]?.intValue ?? 1
                guard (1...3).contains(clicks) else { return failure("clicks must be 1, 2 or 3.") }
                var modifiers: [String] = []
                if let value = arguments["modifiers"] {
                    guard case let .array(items) = value else { return failure("modifiers must be a list.") }
                    for item in items {
                        guard let key = item.stringValue?.lowercased(), modifierKeys[key] != nil else {
                            return failure("modifiers may be ctrl, alt, shift, win (meta/cmd mean win).")
                        }
                        modifiers.append(key)
                    }
                }
                return .success(.click(captureID: capture, at: at, button: button, clicks: clicks, modifiers: modifiers))
            case moveMouse:
                guard let to = point(arguments) else { return failure("x and y must be integers.") }
                return .success(.move(captureID: capture, to: to))
            case drag:
                guard let from = point(arguments, "from_x", "from_y"), let to = point(arguments, "to_x", "to_y") else {
                    return failure("from_x, from_y, to_x and to_y must be integers.")
                }
                return .success(.drag(captureID: capture, from: from, to: to, button: button))
            default:
                guard let at = point(arguments) else { return failure("x and y must be integers.") }
                let down = arguments["down"]?.intValue ?? 0
                let right = arguments["right"]?.intValue ?? 0
                guard down != 0 || right != 0, abs(down) <= 20, abs(right) <= 20 else {
                    return failure("down and/or right must be non-zero notches from -20 to 20.")
                }
                return .success(.scroll(captureID: capture, at: at, down: down, right: right))
            }
        case typeText:
            guard let session = AIShareTools.sessionID(arguments) else { return failure("session_id is required.") }
            guard let text = arguments["text"]?.stringValue, !text.isEmpty else { return failure("text is required.") }
            guard text.count <= maximumTextLength else {
                return failure("text is limited to \(maximumTextLength) characters per call.")
            }
            guard !text.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) else {
                return failure("type_text takes one line: no newlines, tabs or control characters. "
                    + "Use press_keys for Enter or Tab.")
            }
            return .success(.type(sessionID: session, text: text))
        case pressKeys:
            guard let session = AIShareTools.sessionID(arguments) else { return failure("session_id is required.") }
            guard case let .array(items)? = arguments["keys"], !items.isEmpty, items.count <= 6 else {
                return failure("keys must list 1 to 6 keys pressed together, e.g. [\"ctrl\",\"c\"].")
            }
            var keys: [String] = []
            for item in items {
                guard let key = item.stringValue?.lowercased(), Self.keys[key] != nil else {
                    return failure("Unknown key \(item.compactString). Use names like ctrl, alt, shift, win, enter, "
                        + "tab, esc, backspace, delete, up, f5, a–z, 0–9.")
                }
                keys.append(key)
            }
            let repeatCount = arguments["repeat"]?.intValue ?? 1
            guard (1...20).contains(repeatCount) else { return failure("repeat must be 1 to 20.") }
            return .success(.keys(sessionID: session, keys: keys, repeatCount: repeatCount))
        default:
            return failure("Unknown tool.")
        }
    }

    // MARK: Events

    /// Mapped remote points for the pointer requests, in the order the request names them.
    public static func events(for request: Request, remote: [Point]) -> [AIInputEvent] {
        switch request {
        case let .click(_, _, button, clicks, modifiers):
            let at = remote[0]
            var events: [AIInputEvent] = [.move(x: at.x, y: at.y), .wait(milliseconds: 40)]
            let codes = modifiers.compactMap { modifierKeys[$0] }
            events += codes.map { .key(scancode: $0, down: true) }
            for index in 0..<clicks {
                if index > 0 { events.append(.wait(milliseconds: 60)) }
                events += [.button(button, down: true, x: at.x, y: at.y), .wait(milliseconds: 40),
                           .button(button, down: false, x: at.x, y: at.y)]
            }
            events += codes.reversed().map { .key(scancode: $0, down: false) }
            return events
        case .move:
            return [.move(x: remote[0].x, y: remote[0].y)]
        case let .drag(_, _, _, button):
            let from = remote[0], to = remote[1]
            var events: [AIInputEvent] = [.move(x: from.x, y: from.y), .wait(milliseconds: 40),
                                          .button(button, down: true, x: from.x, y: from.y), .wait(milliseconds: 120)]
            let steps = 12
            for step in 1...steps {
                let x = from.x + (to.x - from.x) * step / steps
                let y = from.y + (to.y - from.y) * step / steps
                events += [.move(x: x, y: y), .wait(milliseconds: 16)]
            }
            events += [.wait(milliseconds: 100), .button(button, down: false, x: to.x, y: to.y)]
            return events
        case let .scroll(_, _, down, right):
            let at = remote[0]
            var events: [AIInputEvent] = [.move(x: at.x, y: at.y), .wait(milliseconds: 30)]
            if down != 0 { events.append(.wheel(x: at.x, y: at.y, delta: -down * 120, horizontal: false)) }
            if right != 0 { events.append(.wheel(x: at.x, y: at.y, delta: right * 120, horizontal: true)) }
            return events
        case let .type(_, text):
            return [.text(text)]
        case let .keys(_, names, repeatCount):
            let codes = names.compactMap { keys[$0] }
            var events: [AIInputEvent] = []
            for index in 0..<repeatCount {
                if index > 0 { events.append(.wait(milliseconds: 40)) }
                events += codes.map { .key(scancode: $0, down: true) }
                events.append(.wait(milliseconds: 30))
                events += codes.reversed().map { .key(scancode: $0, down: false) }
            }
            return events
        }
    }

    /// How long the engine may take to send `events` (8 ms per typed character plus the waits).
    public static func expectedDuration(_ events: [AIInputEvent]) -> Duration {
        var milliseconds = 0
        for event in events {
            switch event {
            case let .wait(ms): milliseconds += ms
            case let .text(text): milliseconds += text.utf16.count * 9
            default: break
            }
        }
        return .milliseconds(milliseconds + 5000)
    }

    // MARK: Schemas

    private static let captureProperties: [String: MCPJSON] = [
        "capture_id": ["type": "string", "description": "From the screenshot whose pixels x/y refer to."],
        "operation_id": ["type": "string", "description": .string(
            "Optional id you choose; repeating a call with the same id returns the first result instead of "
            + "acting twice.")],
    ]

    private static func schema(_ properties: [String: MCPJSON], required: [String]) -> MCPJSON {
        .object(["type": "object", "properties": .object(properties),
                 "required": .array(required.map { .string($0) }), "additionalProperties": false])
    }

    public static var tools: [MCPTool] {
        let coordinate: MCPJSON = ["type": "integer", "minimum": 0]
        let button: MCPJSON = ["type": "string", "enum": ["left", "right", "middle"], "default": "left"]
        return [
            MCPTool(name: click, title: "点击",
                    description: "Click at (x, y) in the pixels of the screenshot capture_id. Needs a session the user "
                        + "allowed AI to operate; the first input asks the user to approve you. Returns status sent: "
                        + "check the result with a new screenshot.",
                    inputSchema: schema(captureProperties.merging([
                        "x": coordinate, "y": coordinate, "button": button,
                        "clicks": ["type": "integer", "minimum": 1, "maximum": 3, "default": 1],
                        "modifiers": ["type": "array", "items": ["type": "string",
                                                                  "enum": ["ctrl", "alt", "shift", "win"]]],
                    ]) { $1 }, required: ["capture_id", "x", "y"]),
                    readOnly: false),
            MCPTool(name: moveMouse, title: "移动指针",
                    description: "Move the remote pointer to (x, y) of screenshot capture_id, e.g. to show a tooltip.",
                    inputSchema: schema(captureProperties.merging(["x": coordinate, "y": coordinate]) { $1 },
                                        required: ["capture_id", "x", "y"]),
                    readOnly: false),
            MCPTool(name: drag, title: "拖动",
                    description: "Press at (from_x, from_y), move to (to_x, to_y) and release, in pixels of screenshot "
                        + "capture_id.",
                    inputSchema: schema(captureProperties.merging([
                        "from_x": coordinate, "from_y": coordinate, "to_x": coordinate, "to_y": coordinate,
                        "button": button,
                    ]) { $1 }, required: ["capture_id", "from_x", "from_y", "to_x", "to_y"]),
                    readOnly: false),
            MCPTool(name: scroll, title: "滚动",
                    description: "Scroll at (x, y) of screenshot capture_id: down notches (negative scrolls up) and/or "
                        + "right notches (negative scrolls left).",
                    inputSchema: schema(captureProperties.merging([
                        "x": coordinate, "y": coordinate,
                        "down": ["type": "integer", "minimum": -20, "maximum": 20],
                        "right": ["type": "integer", "minimum": -20, "maximum": 20],
                    ]) { $1 }, required: ["capture_id", "x", "y"]),
                    readOnly: false),
            MCPTool(name: typeText, title: "输入文字",
                    description: "Type one line of text (any language) into the focused field. No newlines or tabs: "
                        + "use press_keys for Enter/Tab. Up to \(maximumTextLength) characters.",
                    inputSchema: schema([
                        "session_id": ["type": "string"], "text": ["type": "string"],
                        "operation_id": captureProperties["operation_id"]!,
                    ], required: ["session_id", "text"]),
                    readOnly: false),
            MCPTool(name: pressKeys, title: "按键",
                    description: "Press keys together and release them, e.g. [\"ctrl\",\"c\"], [\"win\",\"r\"], "
                        + "[\"enter\"]. Names: ctrl alt shift win, enter tab esc backspace delete insert home end "
                        + "pageup pagedown up down left right space f1–f12 a–z 0–9 and punctuation. On a Windows "
                        + "remote meta/cmd mean win.",
                    inputSchema: schema([
                        "session_id": ["type": "string"],
                        "keys": ["type": "array", "items": ["type": "string"], "minItems": 1, "maxItems": 6],
                        "repeat": ["type": "integer", "minimum": 1, "maximum": 20, "default": 1],
                        "operation_id": captureProperties["operation_id"]!,
                    ], required: ["session_id", "keys"]),
                    readOnly: false),
        ]
    }
}
