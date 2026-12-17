import SoleilCore
import SwiftUI

// Motion shared by every page: under Reduce Motion nothing moves, grows or
// shakes (fades stay), and anything that repeats pauses while Soleil is not the active app.

/// A faint light following the pointer over a card. It fades in and out with the hover instead of
/// popping, and stays where the pointer left while it fades.
struct CardSpotlight: ViewModifier {
    let isHovering: Bool
    @State private var point: CGPoint?
    @SoleilReduceMotion private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        let visible = isHovering && !reduceMotion && point != nil
        content
            .overlay {
                GeometryReader { proxy in
                    let point = point ?? CGPoint(x: proxy.size.width / 2, y: proxy.size.height / 2)
                    RadialGradient(colors: [Color.white.opacity(colorScheme == .dark ? 0.07 : 0.22), .clear],
                                   center: UnitPoint(x: point.x / max(proxy.size.width, 1),
                                                     y: point.y / max(proxy.size.height, 1)),
                                   startRadius: 0, endRadius: 160)
                }
                .clipShape(RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius, style: .continuous))
                .opacity(visible ? 1 : 0)
                .animation(SoleilMotion.hover, value: visible)
                .allowsHitTesting(false)
            }
            .onContinuousHover { phase in
                if case .active(let location) = phase { point = location }
            }
    }
}

/// A page fades in from the canvas when it is chosen in the sidebar. Only the new page fades: the
/// old one is gone at once, so two pages' toolbars never show together.
struct PageEntrance: ViewModifier {
    @State private var shown = false

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0)
            .onAppear { withAnimation(SoleilMotion.page) { shown = true } }
    }
}

/// Cards fade and rise 4 pt into place, the first six 20 ms apart and the rest with the sixth,
/// only the first time a page shows them after launch.
struct StaggeredEntrance: ViewModifier {
    let page: String
    let index: Int
    @State private var shown = false
    @SoleilReduceMotion private var reduceMotion

    @MainActor private static var played: Set<String> = []

    func body(content: Content) -> some View {
        let animate = !reduceMotion && !Self.played.contains(page)
        content
            .opacity(!animate || shown ? 1 : 0)
            .offset(y: !animate || shown ? 0 : 4)
            .onAppear {
                guard animate else { return }
                withAnimation(SoleilMotion.enter?.delay(Double(min(index, 5)) * 0.02)) { shown = true }
                // Keep the page's first pass going for the cards that appear in it, then stop.
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(600))
                    Self.played.insert(page)
                }
            }
    }
}

/// A horizontal shake for a refused action: bump `trigger` to play it once. Three swings, each
/// smaller than the one before, so it settles instead of stopping dead.
struct ShakeEffect: GeometryEffect {
    var travel: CGFloat
    var animatableData: CGFloat {
        get { travel }
        set { travel = newValue }
    }

    func effectValue(size: CGSize) -> ProjectionTransform {
        // 0 → 1 over one shake; whole numbers are rest.
        let progress = travel - travel.rounded(.down)
        let swing = 7 * pow(1 - progress, 2) * sin(progress * .pi * 6)
        return ProjectionTransform(CGAffineTransform(translationX: swing, y: 0))
    }
}

extension View {
    func shake(_ trigger: Int) -> some View {
        modifier(ShakeModifier(trigger: trigger))
    }
}

/// The shake, left out under Reduce Motion.
private struct ShakeModifier: ViewModifier {
    let trigger: Int
    @SoleilReduceMotion private var reduceMotion

    func body(content: Content) -> some View {
        if reduceMotion {
            content
        } else {
            content.modifier(ShakeEffect(travel: CGFloat(trigger))).animation(.linear(duration: 0.42), value: trigger)
        }
    }
}

/// Connecting or logging in: three amber dots rising one after another.
struct HandshakeDots: View {
    var color: Color = SoleilTheme.statusColor(.connecting)
    var dotSize: CGFloat = 4
    var spacing: CGFloat = 3
    @SoleilReduceMotion private var reduceMotion
    /// False while Soleil is not the active app (on macOS `scenePhase` stays active then).
    @Environment(\.appearsActive) private var appearsActive

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion || !appearsActive)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: spacing) {
                ForEach(0..<3, id: \.self) { index in
                    // Each dot rises for the first half of its 1.1 s turn and rests for the second.
                    let wave = sin((t * 2 * .pi / 1.1) - Double(index) * 0.8)
                    let lift = reduceMotion || !appearsActive ? 0 : max(0, wave)
                    Circle()
                        .fill(color)
                        .frame(width: dotSize, height: dotSize)
                        .opacity(reduceMotion ? 1 : 0.45 + 0.55 * lift)
                        .offset(y: -dotSize * 0.6 * lift)
                }
            }
            .frame(height: dotSize * 1.8, alignment: .bottom)
        }
        .accessibilityHidden(true)
    }
}

/// The green mark of a logged-in host or a connected desktop. With `playsIntro` it first draws a
/// check in a filled circle while one ring spreads out and thins, then shrinks into the steady dot
/// (or, with `settlesToCheck`, stays a check). Under Reduce Motion it is the final mark at once.
struct ConnectedMark: View {
    var color: Color = SoleilTheme.reachabilityOnline
    var playsIntro = false
    var settlesToCheck = false
    /// The steady dot.
    var dotSize: CGFloat = 7
    /// The circle the check is drawn in.
    var checkSize: CGFloat = 13

    private enum Phase { case start, drawn, settled }
    @State private var phase: Phase = .settled
    @State private var ripple: CGFloat = 1
    @SoleilReduceMotion private var reduceMotion

    var body: some View {
        let size = settlesToCheck ? checkSize : dotSize
        let circle: CGFloat = switch phase {
        case .start: checkSize * 0.4
        case .drawn: checkSize
        case .settled: settlesToCheck ? checkSize : dotSize
        }
        let showsCheck = settlesToCheck || phase != .settled
        Color.clear
            .frame(width: size, height: size)
            .overlay {
                ZStack {
                    RippleRing(progress: ripple)
                        .fill(color)
                        .frame(width: checkSize, height: checkSize)
                        .scaleEffect(1 + ripple * 1.3)
                        .opacity(ripple < 1 ? Double(0.7 * (1 - ripple)) : 0)
                    Circle()
                        .fill(color)
                        .frame(width: circle, height: circle)
                        .opacity(phase == .start ? 0 : 1)
                    CheckShape()
                        .trim(from: 0, to: phase == .start ? 0 : 1)
                        .stroke(Color.white,
                                style: StrokeStyle(lineWidth: checkSize * 0.13, lineCap: .round, lineJoin: .round))
                        .frame(width: checkSize, height: checkSize)
                        .opacity(showsCheck ? 1 : 0)
                }
                .fixedSize()
            }
            .onAppear { if playsIntro { play() } }
            .onChange(of: playsIntro) { _, now in if now { play() } }
            .accessibilityHidden(true)
    }

    private func play() {
        guard !reduceMotion else { phase = .settled; return }
        var reset = Transaction()
        reset.disablesAnimations = true
        withTransaction(reset) {
            phase = .start
            ripple = 0
        }
        withAnimation(.easeOut(duration: 0.32)) { phase = .drawn }
        withAnimation(.easeOut(duration: 0.7).delay(0.1)) { ripple = 1 }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1100))
            guard phase == .drawn else { return }
            withAnimation(SoleilMotion.settle(0.3)) { phase = .settled }
        }
    }
}

/// A ring whose line thins from 1.6 pt to nothing as `progress` goes from 0 to 1.
private struct RippleRing: Shape {
    var progress: CGFloat
    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func path(in rect: CGRect) -> Path {
        let width = max(0.01, 1.6 * (1 - progress))
        return Path(ellipseIn: rect.insetBy(dx: width / 2, dy: width / 2))
            .strokedPath(StrokeStyle(lineWidth: width))
    }
}

/// A check mark, drawn left to right so `trim` draws it like a pen.
private struct CheckShape: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX + rect.width * 0.29, y: rect.minY + rect.height * 0.52))
        path.addLine(to: CGPoint(x: rect.minX + rect.width * 0.44, y: rect.minY + rect.height * 0.67))
        path.addLine(to: CGPoint(x: rect.minX + rect.width * 0.72, y: rect.minY + rect.height * 0.36))
        return path
    }
}

/// A value with a copy button that answers with a short "已复制" bubble.
struct CopyableValue: View {
    let value: String
    @State private var copied = 0
    @State private var showsBubble = false
    @SoleilReduceMotion private var reduceMotion

    var body: some View {
        HStack(spacing: 6) {
            Text(value).textSelection(.enabled)
            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(value, forType: .string)
                copied += 1
                withAnimation(reduceMotion ? nil : SoleilMotion.spring) { showsBubble = true }
                let mine = copied
                Task { @MainActor in
                    try? await Task.sleep(for: .seconds(1.2))
                    if copied == mine { withAnimation(reduceMotion ? nil : SoleilMotion.quick) { showsBubble = false } }
                }
            } label: {
                Image(systemName: showsBubble ? "checkmark" : "doc.on.doc")
                    .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
            }
            .buttonStyle(.borderless)
            .help("复制")
            .overlay(alignment: .top) {
                if showsBubble {
                    Text("已复制")
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .soleilGlass(in: Capsule())
                        .fixedSize()
                        .offset(y: -20)
                        .transition(.scale(scale: 0.95, anchor: .bottom).combined(with: .opacity))
                }
            }
        }
    }
}

extension GridNavigation.Direction {
    /// The arrow key's direction; nil for other keys.
    init?(_ key: KeyEquivalent) {
        switch key {
        case .leftArrow: self = .left
        case .rightArrow: self = .right
        case .upArrow: self = .up
        case .downArrow: self = .down
        default: return nil
        }
    }
}
