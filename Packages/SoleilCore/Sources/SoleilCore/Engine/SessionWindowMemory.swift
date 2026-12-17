import CoreGraphics
import Foundation

/// Where each device's desktop window was when its last windowed session ended on this Mac, so
/// the next one opens there at the same size. Stored in the app's preferences, never in
/// `connections.json`: another Mac has other screens.
public struct SessionWindowMemory {
    public static let defaultsKey = "sessionWindowFrames"

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    /// A remembered size is honoured only where the window decides the desktop's size:
    /// windowed, matching the screen, Retina with dynamic resolution. Other windows have the
    /// size their resolution gives them.
    public static func applies(to profile: ConnectionProfile) -> Bool {
        profile.display.windowMode == .windowed && profile.resolution.mode == .matchScreen
            && profile.display.pixelDensity == .retina && profile.display.dynamicResolution
    }

    /// `x,y,w,h` in SDL points, for `SOLEIL_RESTORE_WINDOW`.
    public func frame(for id: UUID) -> String? {
        guard let value = stored[id.uuidString], Self.isFrame(value) else { return nil }
        return value
    }

    /// Keep the window of a session's last report. A session that ended full screen, or
    /// reported no window, leaves the frame from before.
    public func remember(_ stats: EngineStats?, for id: UUID) {
        guard let value = stats?.windowRestoreValue, Self.isFrame(value) else { return }
        var frames = stored
        frames[id.uuidString] = value
        defaults.set(frames, forKey: Self.defaultsKey)
    }

    /// The area a "match screen" session is sized to, narrowed to a remembered window so the
    /// desktop starts at the window's size instead of being resized once it opens. A window
    /// smaller than the smallest session leaves the screen as it is.
    public static func screen(_ screen: ScreenSize, fitting frame: String?) -> ScreenSize {
        guard let frame, isFrame(frame) else { return screen }
        let numbers = frame.split(separator: ",").compactMap { Int($0) }
        let width = min(numbers[2], screen.width), height = min(numbers[3], screen.height)
        guard width >= ResolutionOption.widthRange.lowerBound,
              height >= ResolutionOption.heightRange.lowerBound else { return screen }
        var fitted = screen
        fitted.width = width
        fitted.height = height
        return fitted
    }

    public func forget(_ id: UUID) {
        var frames = stored
        guard frames.removeValue(forKey: id.uuidString) != nil else { return }
        defaults.set(frames, forKey: Self.defaultsKey)
    }

    private var stored: [String: String] {
        defaults.dictionary(forKey: Self.defaultsKey) as? [String: String] ?? [:]
    }

    /// Four integers, the size positive, all within what the engine accepts.
    static func isFrame(_ value: String) -> Bool {
        let fields = value.split(separator: ",", omittingEmptySubsequences: false)
        guard fields.count == 4 else { return false }
        let numbers = fields.compactMap { Int($0) }
        guard numbers.count == 4, numbers.allSatisfy({ (-100_000...100_000).contains($0) }) else { return false }
        return numbers[2] > 0 && numbers[3] > 0
    }
}

/// Where a desktop session opens when its connection names a screen. AppKit puts the origin at
/// the bottom left of the primary screen; SDL (and `SOLEIL_RESTORE_WINDOW`) at its top left.
public enum ScreenPlacement {
    /// `x,y` in SDL points: the bundled engine opens the session on the display containing it.
    public static let displayPointVariable = "SOLEIL_DISPLAY_POINT"

    /// The centre of an AppKit `frame`, as SDL `x,y`.
    public static func sdlCenter(of frame: CGRect, primaryHeight: CGFloat) -> String {
        let x = Int(frame.midX.rounded(.down))
        let y = Int((primaryHeight - frame.midY).rounded(.down))
        return "\(x),\(y)"
    }

    /// Whether a remembered SDL window `x,y,w,h` has its centre on the AppKit `frame`.
    public static func window(_ value: String, isOn frame: CGRect, primaryHeight: CGFloat) -> Bool {
        let numbers = value.split(separator: ",").compactMap { Double($0) }
        guard numbers.count == 4 else { return false }
        let center = CGPoint(x: numbers[0] + numbers[2] / 2, y: primaryHeight - (numbers[1] + numbers[3] / 2))
        return frame.contains(center)
    }
}
