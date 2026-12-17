import AppKit
import SwiftUI

/// All visual tokens in one place. Change values here (and preview with Xcode
/// Previews) to restyle the app without touching the views.
enum SoleilTheme {
    // MARK: Colors

    /// 青天蓝, or the system accent (`AppAccent`). Status colors below never follow it.
    @MainActor static var accent: Color { AppAccent.shared.color }
    @MainActor static var onAccent: Color { AppAccent.shared.onAccent }
    // Surfaces in four layers: the sidebar stays the system's, the content canvas (L1), cards and
    // list containers (L2), and floating layers (L3, system materials). Each colour has a dark,
    // dark high-contrast, light and light high-contrast value.
    static let canvasBackground = dynamic(dark: 0x1C1C1F, darkHC: 0x121215, light: 0xF6F6F8, lightHC: 0xECECF0)
    static let cardBackground = dynamic(dark: 0x242428, darkHC: 0x1E1E22, light: 0xFFFFFF, lightHC: 0xFFFFFF)
    static let cardHoverBackground = dynamic(dark: 0x2A2A30, darkHC: 0x27272D, light: 0xFAFAFC, lightHC: 0xF4F5F8)
    /// Logs and other terminal-like text: dark in both appearances.
    static let codeBackground = Color(nsColor: NSColor(rgb: 0x141417))
    /// Under a pressed mouse button: a card darkens instead of shrinking.
    static let cardPressedBackground = dynamic(dark: 0x202024, darkHC: 0x19191C, light: 0xF0F0F3, lightHC: 0xE6E7EC)
    static let cardBorder = dynamic(white: 0.08, whiteHC: 0.32, black: 0.08, blackHC: 0.35)
    static let cardHoverBorder = dynamic(white: 0.15, whiteHC: 0.55, black: 0.16, blackHC: 0.55)
    /// A 1 pt highlight along a card's top edge, dark mode only.
    static let cardTopHighlight = dynamic(white: 0.12, whiteHC: 0.36, black: 0, blackHC: 0)
    static let hairlineDivider = dynamic(white: 0.06, whiteHC: 0.22, black: 0.07, blackHC: 0.25)
    /// The accent laid over a selected card or row.
    static let selectionTintOpacity = 0.08
    @MainActor static var cardSelectedBorder: Color { accent }
    @MainActor static var iconBackground: Color { accent.opacity(0.14) }
    @MainActor static var iconForeground: Color { accent }
    static let secondaryText = Color.secondary
    static let warning = Color.orange
    static let danger = Color.red
    static let reachabilityOnline = Color.green
    static let reachabilityOffline = Color.gray

    static func statusColor(_ status: SessionStatus) -> Color {
        switch status {
        case .tunneling, .launching, .connecting, .reconnecting, .tunnelReconnecting, .waitingToReconnect,
             .selectingRoute, .switchingQuality, .checkingBeforeWake, .waking:
            return .orange
        case .connected: return .green
        case .running: return .blue
        }
    }

    // MARK: Shape & spacing

    static let cardCornerRadius: CGFloat = 12
    static let cardPadding: CGFloat = 12
    static let cardMinWidth: CGFloat = 268
    static let cardSpacing: CGFloat = 12
    /// Selection ring: thicker with Increase Contrast.
    static let cardSelectedBorderWidth: CGFloat = 1.5
    static let cardSelectedBorderWidthHC: CGFloat = 2
    /// Room kept at the end of a card's title line for its hover controls (编辑, ⋯).
    static let cardHoverControlsWidth: CGFloat = 50
    /// The quiet edit and "…" buttons in a card's corner.
    static let cardCornerButtonSize = CGSize(width: 22, height: 20)
    /// A row of the SSH host list: a card of its own.
    static let rowCardHeight: CGFloat = 60
    static let rowCardSpacing: CGFloat = 8
    /// From this width a host row has room for 编辑, ⋯ and 桌面 beside 文件 and 终端.
    static let rowCardWideWidth: CGFloat = 440
    static let avatarSize: CGFloat = 36
    static let rowAvatarSize: CGFloat = 32
    static let tableAvatarSize: CGFloat = 24
    /// Corner radius as a share of the avatar's side (9 pt at 36 pt).
    static let avatarCornerRatio: CGFloat = 0.25
    /// The card "…" button: as easy to hit as 切换 and 断开.
    static let cardMoreButtonWidth: CGFloat = 24
    static let cardMoreButtonHeight: CGFloat = 16
    static let gridPadding: CGFloat = 20
    static let iconSize: CGFloat = 40
    static let iconCornerRadius: CGFloat = 10
    static let rowIconSize: CGFloat = 26
    static let reachabilityDotSize: CGFloat = 9
    static let reachabilityDotBorder: CGFloat = 1.5
    static let reachabilitySubtitleSpacing: CGFloat = 4
    static let reachabilityBannerPadding: CGFloat = 8

    // MARK: Fonts

    /// The page header's title and its count.
    /// Large, heavy and set tight, with the count beside it in gray monospaced digits.
    static let pageTitle = Font.system(size: 24, weight: .heavy)
    static let pageMeta = Font.system(size: 13, weight: .medium, design: .monospaced)
    static let cardTitle = Font.headline
    static let cardSubtitle = Font.subheadline
    static let cardDetail = Font.caption
    static let address = Font.system(.caption, design: .monospaced)
    static let monospaced = Font.system(.caption, design: .monospaced)

    // MARK: Sheets

    static let editorSize = CGSize(width: 600, height: 560)
    /// The device editor, with its page sidebar.
    static let editorMinSize = CGSize(width: 680, height: 520)
    static let editorIdealSize = CGSize(width: 740, height: 580)
    static let passwordSheetWidth: CGFloat = 380
    static let errorSheetWidth: CGFloat = 520

    // MARK: Session performance

    static let monitorCursor = Color.primary.opacity(0.75)
    static let monitorPalette: [Color] = [.blue, .orange, .green, .purple, .teal, .pink, .indigo]
    static let monitorDefaultSize = CGSize(width: 1060, height: 790)
    static let monitorMinimumSize = CGSize(width: 880, height: 560)
    static let historyMinimumSize = CGSize(width: 540, height: 360)
    static let monitorSpacing: CGFloat = 16
    static let monitorCompactSpacing: CGFloat = 10
    static let monitorMetricSpacing: CGFloat = 4
    static let monitorMetricMinWidth: CGFloat = 136
    static let monitorMetricMinHeight: CGFloat = 42
    static let monitorChartHeight: CGFloat = 145
    static let monitorAxisLabelWidth: CGFloat = 46
    static let monitorControlsHeight: CGFloat = 28
    static let monitorPanelHeight: CGFloat = 240
    static let monitorChartPointBudget = 600
    static let monitorChartEventBudget = 36
    static let hudSize = CGSize(width: 340, height: 254)
    static let hudPowerNoticeHeight: CGFloat = 26
    static let hudPixelWarningHeight: CGFloat = 40
    static func hudSize(pixelWarning: Bool) -> CGSize {
        CGSize(width: hudSize.width, height: hudSize.height + (pixelWarning ? hudPixelWarningHeight : 0))
    }
    static let hudChartHeight: CGFloat = 28
    static let hudCascade: CGFloat = 19
    static let keyboardModeNoticeSize = CGSize(width: 300, height: 48)
    static let keyboardModeNoticeDuration: Duration = .seconds(1.6)
    /// MCP sharing: the note over a session window when it is shared, looked at or given back.
    static let aiShareNoticeSize = CGSize(width: 360, height: 48)
    static let aiShareNoticeDuration: Duration = .seconds(2.4)
    /// A look by AI is noted at most this often per session.
    static let aiShareLookNoticeInterval: TimeInterval = 8
    /// While AI operates a session: its border, top bar and the marks where it acts. Magenta so it
    /// is never mistaken for the accent or a status colour.
    static let aiControlColor = Color(red: 0.86, green: 0.22, blue: 0.78)
    static let aiControlBorderWidth: CGFloat = 4
    static let aiControlBarSize = CGSize(width: 440, height: 36)
    static let aiControlRippleSize: CGFloat = 64
    static let aiApprovalSize = CGSize(width: 420, height: 170)
    static let clipPasteNoticeWidth: CGFloat = 340
    static let clipPasteNoticeRowHeight: CGFloat = 58
    static let reconnectNoticeSize = CGSize(width: 380, height: 48)
    static let sessionSwitchNoticeSize = CGSize(width: 272, height: 64)
}

/// Motion shared by every page (SSH Deck's timings): 0.14 s for state changes, a 0.22 s spring, 0.28 s to enter.
enum SoleilMotion {
    /// 精简界面 (`AppSettingsKey.leanInterface`) turns every animation below off, so things change
    /// at once and nothing is redrawn frame by frame.
    @MainActor static var isLean: Bool { UserDefaults.standard.bool(forKey: AppSettingsKey.leanInterface) }

    @MainActor static var quick: Animation? { isLean ? nil : .easeOut(duration: 0.14) }
    /// Hover and selection on cards, rows and buttons.
    @MainActor static var hover: Animation? { isLean ? nil : .easeOut(duration: 0.12) }
    /// A page fading in after a sidebar choice.
    @MainActor static var page: Animation? { isLean ? nil : .easeOut(duration: 0.14) }
    /// Grid ↔ list.
    @MainActor static var layout: Animation? { isLean ? nil : .easeInOut(duration: 0.22) }
    @MainActor static var enter: Animation? { isLean ? nil : settle(0.28) }

    /// Things that move or grow (a list item added, a panel shown). None under Reduce Motion, so
    /// they change at once.
    @MainActor static var spring: Animation? {
        isLean || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? nil : settle(0.22)
    }

    /// Fast at first, then easing into place without overshoot, the same curve as the Windows app:
    /// things arrive and stop, they never bounce.
    static func settle(_ duration: Double) -> Animation {
        .timingCurve(0.22, 1, 0.36, 1, duration: duration)
    }

    /// A pressed button or card: in at once, back on the settling curve.
    static let pressScale: CGFloat = 0.97
    static func press(_ isPressed: Bool) -> Animation {
        isPressed ? .easeOut(duration: 0.08) : settle(0.22)
    }
}

extension NSAppearance {
    var isDark: Bool { bestMatch(from: [.darkAqua, .aqua]) == .darkAqua }
    /// Increase Contrast is on.
    var isHighContrast: Bool {
        bestMatch(from: [.accessibilityHighContrastDarkAqua, .accessibilityHighContrastAqua, .darkAqua, .aqua])
            .map { $0 == .accessibilityHighContrastDarkAqua || $0 == .accessibilityHighContrastAqua } ?? false
    }
}

extension SoleilTheme {
    /// An opaque colour per appearance, from 0xRRGGBB values.
    static func dynamic(dark: UInt32, darkHC: UInt32, light: UInt32, lightHC: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let value = appearance.isDark ? (appearance.isHighContrast ? darkHC : dark)
                : (appearance.isHighContrast ? lightHC : light)
            return NSColor(rgb: value)
        })
    }

    /// White over dark surfaces, black over light ones, at the given opacities.
    static func dynamic(white: CGFloat, whiteHC: CGFloat, black: CGFloat, blackHC: CGFloat) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            appearance.isDark
                ? NSColor.white.withAlphaComponent(appearance.isHighContrast ? whiteHC : white)
                : NSColor.black.withAlphaComponent(appearance.isHighContrast ? blackHC : black)
        })
    }
}

extension NSColor {
    /// sRGB from 0xRRGGBB.
    convenience init(rgb: UInt32, alpha: CGFloat = 1) {
        self.init(srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255, green: CGFloat((rgb >> 8) & 0xFF) / 255,
                  blue: CGFloat(rgb & 0xFF) / 255, alpha: alpha)
    }
}

/// The card look shared by devices and SSH hosts: fill, hover, selection ring.
struct MachineCardChrome: ViewModifier {
    let isHovering: Bool
    let isSelected: Bool
    var isTargeted = false
    var padding: CGFloat = SoleilTheme.cardPadding

    @Environment(\.colorSchemeContrast) private var contrast

    @State private var isPressed = false
    @State private var pressOrigin: CGPoint?
    @State private var pressMonitor: Any?

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius, style: .continuous)
        let ring = isSelected || isTargeted
        let ringWidth = contrast == .increased ? SoleilTheme.cardSelectedBorderWidthHC : SoleilTheme.cardSelectedBorderWidth
        let fill = isPressed ? SoleilTheme.cardPressedBackground
            : isHovering ? SoleilTheme.cardHoverBackground : SoleilTheme.cardBackground
        return content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            // Only the chrome fades; the card's own content keeps its own timing.
            .animation(SoleilMotion.hover) { card in
                card
                    .background {
                        shape.fill(fill)
                            .overlay(shape.fill(SoleilTheme.accent.opacity(ring ? SoleilTheme.selectionTintOpacity : 0)))
                    }
                    .modifier(CardSpotlight(isHovering: isHovering))
                    .overlay {
                        shape.strokeBorder(LinearGradient(colors: [SoleilTheme.cardTopHighlight, .clear],
                                                          startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.3)),
                                           lineWidth: 1)
                    }
                    .overlay {
                        shape.strokeBorder(ring ? SoleilTheme.cardSelectedBorder
                                                : isHovering ? SoleilTheme.cardHoverBorder : SoleilTheme.cardBorder,
                                           lineWidth: ring ? ringWidth : 1)
                    }
                    .shadow(color: .black.opacity(isHovering && !isPressed ? 0.14 : 0),
                            radius: isHovering ? 8 : 0, y: isHovering ? 3 : 0)
            }
            .contentShape(shape)
            .onChange(of: isHovering, initial: true) { _, hovering in watchPresses(hovering) }
            .onDisappear { watchPresses(false) }
    }

    /// The press is read from the mouse events themselves while the pointer is over the card, so no
    /// gesture competes with the card's click, double click, drags and drops.
    private func watchPresses(_ hovering: Bool) {
        if hovering, pressMonitor == nil {
            pressMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .leftMouseDragged]) { event in
                switch event.type {
                case .leftMouseDown:
                    pressOrigin = event.locationInWindow
                    isPressed = true
                case .leftMouseDragged:
                    // A drag that has really started is no press.
                    if let origin = pressOrigin, isPressed,
                       hypot(event.locationInWindow.x - origin.x, event.locationInWindow.y - origin.y) > 4 {
                        isPressed = false
                    }
                default:
                    pressOrigin = nil
                    if isPressed { isPressed = false }
                }
                return event
            }
        } else if !hovering {
            if let pressMonitor { NSEvent.removeMonitor(pressMonitor) }
            pressMonitor = nil
            pressOrigin = nil
            isPressed = false
        }
    }
}

/// A rounded L2 container for lists and tables on the canvas.
struct SurfaceContainer: ViewModifier {
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius, style: .continuous)
        return content
            .background(shape.fill(SoleilTheme.cardBackground))
            .clipShape(shape)
            .overlay(shape.strokeBorder(SoleilTheme.cardBorder, lineWidth: 1))
    }
}

/// What a machine can do besides its own protocol: "SSH" on a device, "桌面" on an SSH host.
struct CapabilityTag: View {
    let title: String
    let symbol: String

    var body: some View {
        Label(title, systemImage: symbol)
            .labelStyle(.titleAndIcon)
            .font(.caption2.weight(.medium))
            .foregroundStyle(SoleilTheme.secondaryText)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Color.primary.opacity(0.07), in: Capsule())
            .fixedSize()
    }
}
