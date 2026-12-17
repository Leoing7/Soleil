import AppKit
import Observation
import SwiftUI

/// The app's accent color, 青天蓝 by default.
enum AccentStyle: String, CaseIterable {
    case blue, system

    var title: String {
        switch self {
        case .blue: return "青天蓝"
        case .system: return "跟随系统强调色"
        }
    }

    /// Migrates legacy `"gold"` preference values to the current app brand accent.
    static func fromStored(_ raw: String?) -> AccentStyle {
        switch raw {
        case AccentStyle.system.rawValue: return .system
        default: return .blue
        }
    }
}

/// The chosen accent: `SoleilTheme` reads it, and every window root applies `tint`.
///
/// The asset catalog's `AccentColor` (青天蓝: light #1449A8, dark #2D72DE) is the global accent,
/// which macOS uses only while the system accent is "多色" (then AppKit draws selected tabs and
/// default buttons in 青天蓝, with white text). "青天蓝" under another system accent sets it as
/// `.tint` explicitly; under "多色" it does not, because an explicit tint also colors every bordered
/// button's label. "跟随系统强调色" uses `Color.accentColor`: 青天蓝 under "多色", else the system's
/// choice. Views re-render on a change because `style` and `systemAccentIsMulticolor` are observed.
@MainActor @Observable
final class AppAccent {
    static let shared = AppAccent()

    /// Read from the asset by name, which the system accent never replaces.
    static let brand = Color("AccentColor", bundle: .main)

    private(set) var style: AccentStyle
    /// "多色" leaves `AppleAccentColor` unset in the global domain.
    private(set) var systemAccentIsMulticolor = AppAccent.readSystemAccentIsMulticolor()

    private init() {
        style = AccentStyle.fromStored(UserDefaults.standard.string(forKey: AppSettingsKey.accentStyle))
        NotificationCenter.default.addObserver(forName: NSColor.systemColorsDidChangeNotification, object: nil,
                                               queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.systemAccentIsMulticolor = AppAccent.readSystemAccentIsMulticolor()
            }
        }
    }

    private static func readSystemAccentIsMulticolor() -> Bool {
        UserDefaults.standard.object(forKey: "AppleAccentColor") == nil
    }

    func setStyle(_ style: AccentStyle) {
        self.style = style
        UserDefaults.standard.set(style.rawValue, forKey: AppSettingsKey.accentStyle)
    }

    var color: Color { style == .blue ? Self.brand : .accentColor }

    /// `nil` keeps SwiftUI's default: the global 青天蓝 under "多色", else the system accent.
    var tint: Color? { style == .blue && !systemAccentIsMulticolor ? Self.brand : nil }

    /// Text on an accent fill. White on both light 青天蓝 (#1449A8, 8.24:1) and dark 青天蓝
    /// (#2D72DE, 4.57:1) meets WCAG AA; a system accent gets black when it is light (yellow, green).
    var onAccent: Color { style == .blue ? .white : Self.onSystemAccent }

    private static let onSystemAccent = Color(nsColor: NSColor(name: nil) { appearance in
        var light = false
        appearance.performAsCurrentDrawingAppearance {
            if let accent = NSColor.controlAccentColor.usingColorSpace(.sRGB) {
                light = 0.2126 * accent.redComponent + 0.7152 * accent.greenComponent
                    + 0.0722 * accent.blueComponent > 0.6
            }
        }
        return light ? .black : .white
    })
}

private struct AccentTint: ViewModifier {
    func body(content: Content) -> some View {
        content.tint(AppAccent.shared.tint)
    }
}

extension View {
    /// Applied once at the root of every window.
    func soleilAccentTint() -> some View { modifier(AccentTint()) }
}
