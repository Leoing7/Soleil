import Foundation

/// Lifecycle events emitted by the patched engine (`SOLEIL_EVENT_PROTOCOL=1`).
public enum EngineEvent: Equatable, Sendable {
    case connecting
    case connected(width: Int?, height: Int?)
    case reconnecting(attempt: Int, max: Int, delayMs: Int)
    case reconnected
    case stats(EngineStats)
    case autodetect(EngineAutoDetect)
    case drop(paths: [String])
    case hotkey(EngineHotkey)
    case disconnected
    case exit(code: Int, tag: String?, message: String?)
    case keyboardMode(mode: KeyboardMode, reason: KeyboardModeFallback?)
    case inputSource(EngineInputSource)
    case systemShortcuts(authorized: Bool)
    case connectionPhase(EngineConnectionPhase, elapsedMs: UInt64)
    /// Windows refused a RemoteApp program (`TS_RAIL_EXEC_RESULT`). `first` is the program
    /// the session was opened for; the engine then ends the session.
    case remoteAppFailed(result: Int, first: Bool)
    /// A crop-mode window got the focus here (its remote window id).
    case cropFocus(window: UInt32)
    /// §4: a paste of files from the remote clipboard into a Mac app (`ClipTransfer`).
    case clipTransfer(ClipTransfer)
    case railLaunchSent
    /// MCP: the user pressed a key, button or wheel in the session while AI input was allowed.
    case aiUserInput
    case railWindow(RemoteAppWindow)
    case railWindowClosed(id: UInt32)
    case railWindowIcon(id: UInt32, RemoteAppWindowIcon)

    var isLiveOnly: Bool {
        switch self {
        case .inputSource, .railWindow, .railWindowIcon, .railWindowClosed, .clipTransfer: return true
        default: return false
        }
    }
}

/// Parses `@@SOLEIL_EVENT@@ {json}` lines (FreeRDP branch feat/soleil-helper).
public enum FreeRDPEventParser {
    public static let prefix = "@@SOLEIL_EVENT@@"
    public static let supportedVersion = 1

    private struct RawEvent: Decodable {
        var v: Int?
        var type: String
        var code: Int?
        var tag: String?
        var message: String?
        var width: Int?
        var height: Int?
        var attempt: Int?
        var max: Int?
        var delayMs: Int?
        var paths: [String]?
        var name: String?
        var mode: String?
        var reason: String?
        var ascii: Bool?
        var shortLabel: String?
        var source: String?
        var authorized: Bool?
        var phase: String?
        var elapsedMs: UInt64?
        var result: Int?
        var first: Bool?
        var id: UInt64?
        var owner: UInt32?
        var appID: String?
        var image: String?
        var title: String?
        var visible: Bool?
        var reusedStartWindow: Bool?
        var bgra: String?
        var job: UInt64?
        var state: String?
        var bytes: UInt64?
        var total: UInt64?

        var railWindowID: UInt32? {
            guard let id, id != 0 else { return nil }
            return UInt32(exactly: id)
        }
    }

    /// True if the line belongs to the event protocol (even if malformed).
    public static func isEventLine(_ line: String) -> Bool {
        line.hasPrefix(prefix)
    }

    /// Returns nil for ordinary log lines and for malformed or unknown events.
    public static func parse(_ line: String) -> EngineEvent? {
        guard line.hasPrefix(prefix) else { return nil }
        let json = line.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces)
        guard let data = json.data(using: .utf8),
              let raw = try? JSONDecoder().decode(RawEvent.self, from: data) else { return nil }
        if let version = raw.v, version > supportedVersion { return nil }

        switch raw.type {
        case "connecting":
            return .connecting
        case "connected":
            return .connected(width: raw.width, height: raw.height)
        case "reconnecting":
            guard let attempt = raw.attempt, attempt > 0,
                  let max = raw.max, max == 0 || max >= attempt,
                  let delayMs = raw.delayMs, delayMs >= 0 else { return nil }
            return .reconnecting(attempt: attempt, max: max, delayMs: delayMs)
        case "reconnected":
            return .reconnected
        case "ai-user-input":
            return .aiUserInput
        case "stats":
            guard let stats = try? JSONDecoder().decode(EngineStats.self, from: data) else { return nil }
            return .stats(stats)
        case "autodetect":
            guard let value = try? JSONDecoder().decode(EngineAutoDetect.self, from: data),
                  value.rttMs >= 0, value.bandwidthKbps >= 0 else { return nil }
            return .autodetect(value)
        case "drop":
            guard let paths = raw.paths, !paths.isEmpty else { return nil }
            return .drop(paths: paths)
        case "hotkey":
            guard let name = raw.name, let key = EngineHotkey(rawValue: name) else { return nil }
            return .hotkey(key)
        case "keyboard-mode":
            guard let value = raw.mode, let mode = KeyboardMode(rawValue: value) else { return nil }
            return .keyboardMode(mode: mode, reason: raw.reason.flatMap(KeyboardModeFallback.init(rawValue:)))
        case "input-source":
            guard raw.source == nil || raw.source == "local", let ascii = raw.ascii,
                  let label = raw.shortLabel, isInputSourceField(label, maxBytes: 32),
                  let name = raw.name, isInputSourceField(name, maxBytes: 512) else { return nil }
            return .inputSource(EngineInputSource(ascii: ascii, shortLabel: label, name: name))
        case "system-shortcuts":
            guard let authorized = raw.authorized else { return nil }
            return .systemShortcuts(authorized: authorized)
        case "connection-phase":
            guard let value = raw.phase, let phase = EngineConnectionPhase(rawValue: value),
                  let elapsedMs = raw.elapsedMs else { return nil }
            return .connectionPhase(phase, elapsedMs: elapsedMs)
        case "rail-exec-failed":
            guard let result = raw.result else { return nil }
            return .remoteAppFailed(result: result, first: raw.first ?? false)
        case "rail-launch-sent":
            return .railLaunchSent
        case "rail-window":
            guard let id = raw.railWindowID, let visible = raw.visible,
                  let appID = raw.appID, appID.utf8.count <= 1024,
                  let image = raw.image, image.utf8.count <= 1024,
                  let title = raw.title, title.utf8.count <= 2048 else { return nil }
            return .railWindow(RemoteAppWindow(id: id, owner: raw.owner == 0 ? nil : raw.owner,
                                               appID: appID, imageName: image, title: title, visible: visible,
                                               reusedStartWindow: raw.reusedStartWindow ?? false))
        case "rail-window-closed":
            guard let id = raw.railWindowID else { return nil }
            return .railWindowClosed(id: id)
        case "rail-window-icon":
            guard let id = raw.railWindowID, let width = raw.width, let height = raw.height,
                  let bgra = raw.bgra, let icon = RemoteAppWindowIcon(width: width, height: height, hex: bgra)
            else { return nil }
            return .railWindowIcon(id: id, icon)
        case "clip-transfer":
            guard let job = raw.job, job > 0, job <= UInt64(UInt32.max),
                  let state = raw.state.flatMap(ClipTransfer.State.init(rawValue:)),
                  let bytes = raw.bytes, let total = raw.total,
                  let name = raw.name, name.utf8.count <= 1024 else { return nil }
            return .clipTransfer(ClipTransfer(job: UInt32(job), state: state, bytes: bytes, total: total, name: name))
        case "crop-focus":
            guard let id = raw.id, id > 0, id <= UInt64(UInt32.max) else { return nil }
            return .cropFocus(window: UInt32(id))
        case "disconnected":
            return .disconnected
        case "exit":
            guard let code = raw.code else { return nil }
            let tag = (raw.tag?.isEmpty ?? true) ? nil : raw.tag
            let message = (raw.message?.isEmpty ?? true) ? nil : raw.message
            return .exit(code: code, tag: tag, message: message)
        default:
            return nil
        }
    }

    private static func isInputSourceField(_ field: String, maxBytes: Int) -> Bool {
        field.utf8.count <= maxBytes && !field.trimmingCharacters(in: .whitespaces).isEmpty
            && field.rangeOfCharacter(from: .newlines) == nil
    }
}
