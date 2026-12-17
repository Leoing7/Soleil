import Foundation

/// Metadata for the selected macOS keyboard input source.
public struct EngineInputSource: Equatable, Sendable {
    public let ascii: Bool
    public let shortLabel: String
    public let name: String
}

public struct SessionKeyboardMode: Equatable, Sendable {
    public let mode: KeyboardMode
    public let fallback: KeyboardModeFallback?
}

/// Input state for one engine process. Its input source is only valid for the
/// current connected interval and while the effective keyboard mode is text.
public struct SessionInputStatus: Sendable {
    public enum Presentation: Equatable, Sendable {
        case local(EngineInputSource?)
        case remoteKeys
    }

    public private(set) var keyboardMode: SessionKeyboardMode?
    private var inputSource: EngineInputSource?
    private var connected = false

    public init() {}

    public var presentation: Presentation? {
        guard connected, let keyboardMode else { return nil }
        switch keyboardMode.mode {
        case .text: return .local(inputSource)
        case .scancode: return .remoteKeys
        }
    }

    public mutating func consume(_ event: EngineEvent) {
        switch event {
        case .connecting, .disconnected, .exit:
            self = Self()
        case .connected, .reconnected:
            connected = true
        case .reconnecting:
            connected = false
            inputSource = nil
        case let .keyboardMode(mode, reason):
            if keyboardMode?.mode != mode { inputSource = nil }
            keyboardMode = SessionKeyboardMode(mode: mode, fallback: reason)
        case let .inputSource(source):
            guard connected, keyboardMode?.mode == .text else { return }
            inputSource = source
        default:
            break
        }
    }
}
