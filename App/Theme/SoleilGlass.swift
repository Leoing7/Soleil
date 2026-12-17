import SwiftUI

/// Liquid Glass (macOS 26 and later) for what floats over content: notices and bars over a
/// session, panels, the sidebar's footer buttons, the filter track. Cards, lists and forms lying on
/// the flat window background stay solid: there is nothing behind them for glass to bend, and
/// text reads worse on it. No tinted glass either: macOS fades its tint to gray while the window is
/// inactive. On macOS 15 the same places keep the regular material they had.
///
/// Glass and material sample and blur what lies behind them again whenever it changes (a session's
/// picture under a bar, a scrolling list under a panel), so 精简界面 (`AppSettingsKey.leanInterface`)
/// draws a solid surface with a hairline instead.
extension View {
    func soleilGlass<S: Shape>(in shape: S, interactive: Bool = false) -> some View {
        modifier(SoleilGlassSurface(shape: shape, interactive: interactive))
    }

    /// Groups glass shapes that sit close together, so they are drawn as one and blend where they
    /// meet; no grouping is needed before macOS 26 or for solid surfaces.
    func soleilGlassGroup(spacing: CGFloat? = nil) -> some View {
        modifier(SoleilGlassGroup(spacing: spacing))
    }
}

private struct SoleilGlassSurface<S: Shape>: ViewModifier {
    let shape: S
    let interactive: Bool
    @AppStorage(AppSettingsKey.leanInterface) private var lean = false

    func body(content: Content) -> some View {
        if lean {
            content
                .background(shape.fill(SoleilTheme.cardBackground))
                .overlay(shape.stroke(SoleilTheme.cardBorder, lineWidth: 0.5))
        } else if #available(macOS 26, *) {
            content.glassEffect(interactive ? Glass.regular.interactive() : Glass.regular, in: shape)
        } else {
            content.background(.regularMaterial, in: shape)
        }
    }
}

private struct SoleilGlassGroup: ViewModifier {
    let spacing: CGFloat?
    @AppStorage(AppSettingsKey.leanInterface) private var lean = false

    func body(content: Content) -> some View {
        if !lean, #available(macOS 26, *) {
            GlassEffectContainer(spacing: spacing) { content }
        } else {
            content
        }
    }
}

/// True under the system's Reduce Motion or Soleil's 精简界面: nothing moves, grows or shakes, and
/// nothing repeats. Use it wherever `accessibilityReduceMotion` would be read.
@propertyWrapper
struct SoleilReduceMotion: DynamicProperty {
    @Environment(\.accessibilityReduceMotion) private var system
    @AppStorage(AppSettingsKey.leanInterface) private var lean = false

    init() {}

    var wrappedValue: Bool { system || lean }
}
