import SwiftUI

/// The buttons on cards and list rows. `primary` is the resident action (连接, 终端): quiet until
/// its card is hovered or selected, then a solid accent button. `quiet` sits beside it; `plain` is a
/// bare glyph (编辑, ⋯) that shows a soft background under the pointer. A press shrinks it to 0.96.
struct CardButtonStyle: ButtonStyle {
    enum Kind { case primary, quiet, plain }

    var kind: Kind = .quiet
    /// Turns a primary button solid.
    var isEmphasized = false

    func makeBody(configuration: Configuration) -> some View {
        CardButtonBody(configuration: configuration, kind: kind, isEmphasized: isEmphasized)
    }
}

private struct CardButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let kind: CardButtonStyle.Kind
    let isEmphasized: Bool

    @Environment(\.isEnabled) private var isEnabled
    @SoleilReduceMotion private var reduceMotion
    @State private var isHovering = false

    private var solid: Bool { kind == .primary && isEmphasized }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        configuration.label
            .font(.system(size: 12, weight: kind == .primary ? .semibold : .medium))
            .lineLimit(1)
            .foregroundStyle(solid ? SoleilTheme.onAccent : kind == .plain ? SoleilTheme.secondaryText : Color.primary)
            .padding(.horizontal, kind == .plain ? 0 : 9)
            .frame(minWidth: kind == .plain ? SoleilTheme.cardCornerButtonSize.width : 26,
                   minHeight: kind == .plain ? SoleilTheme.cardCornerButtonSize.height : 24)
            .background(shape.fill(fill))
            .overlay(shape.strokeBorder(solid || kind == .plain ? Color.clear : SoleilTheme.cardBorder, lineWidth: 1))
            .contentShape(shape)
            .scaleEffect(configuration.isPressed && !reduceMotion ? SoleilMotion.pressScale : 1)
            .opacity(isEnabled ? 1 : 0.45)
            .onHover { isHovering = $0 }
            .animation(SoleilMotion.hover, value: solid)
            .animation(SoleilMotion.hover, value: isHovering)
            .animation(SoleilMotion.press(configuration.isPressed), value: configuration.isPressed)
    }

    private var fill: Color {
        let pressed = configuration.isPressed
        if solid { return SoleilTheme.accent.opacity(pressed ? 0.8 : 1) }
        switch kind {
        case .plain: return Color.primary.opacity(pressed ? 0.14 : isHovering ? 0.08 : 0)
        default: return Color.primary.opacity(pressed ? 0.16 : isHovering ? 0.11 : 0.06)
        }
    }
}

extension ButtonStyle where Self == CardButtonStyle {
    static func card(_ kind: CardButtonStyle.Kind = .quiet, emphasized: Bool = false) -> CardButtonStyle {
        CardButtonStyle(kind: kind, isEmphasized: emphasized)
    }
}
