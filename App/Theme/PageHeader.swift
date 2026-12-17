import AppKit
import SwiftUI

/// The top of every page in the main window: a 24 pt title with its count on the
/// left, the page's main button and search on the right, and an optional second row of filters.
/// The window toolbar keeps only what belongs to the window (grid or list, sort, 简介).
struct PageHeader<Trailing: View, Filters: View>: View {
    let title: String
    var count: String?
    @ViewBuilder var trailing: Trailing
    @ViewBuilder var filters: Filters

    @State private var width: CGFloat = 1000

    /// Below this the buttons show only their icons (the tooltip names them) and the search box
    /// is shorter.
    private static var compactWidth: CGFloat { 580 }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(title)
                        .font(SoleilTheme.pageTitle)
                        .tracking(-0.5)
                        .accessibilityAddTraits(.isHeader)
                    if let count {
                        Text(count)
                            .font(SoleilTheme.pageMeta)
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .contentTransition(.numericText())
                    }
                }
                .lineLimit(1)
                .fixedSize()
                Spacer(minLength: 8)
                HStack(spacing: 8) { trailing }
                    .modifier(CompactLabels(isCompact: width < Self.compactWidth))
                    .environment(\.pageHeaderCompact, width < Self.compactWidth)
            }
            if Filters.self != EmptyView.self {
                filters
            }
        }
        .padding(.horizontal, SoleilTheme.gridPadding)
        .padding(.top, 14)
        .padding(.bottom, 4)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .animation(SoleilMotion.hover, value: count)
    }
}

private struct CompactLabels: ViewModifier {
    let isCompact: Bool
    func body(content: Content) -> some View {
        if isCompact { content.labelStyle(.iconOnly) } else { content }
    }
}

extension EnvironmentValues {
    /// The page header is narrow (an inspector is open, or the window is small).
    @Entry var pageHeaderCompact = false
}

extension PageHeader where Filters == EmptyView {
    init(title: String, count: String? = nil, @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.count = count
        self.trailing = trailing()
        self.filters = EmptyView()
    }
}

extension PageHeader where Trailing == EmptyView, Filters == EmptyView {
    init(title: String, count: String? = nil) {
        self.init(title: title, count: count) { EmptyView() }
    }
}

/// The search box of a page header: 220 pt, 260 pt while typing in it, ⎋ clears it.
struct PageSearchField: View {
    @Binding var text: String
    let prompt: String
    var isFocused: FocusState<Bool>.Binding
    @State private var focusGuard = SearchFocusGuard()
    @Environment(\.pageHeaderCompact) private var isCompact

    var body: some View {
        let focused = isFocused.wrappedValue
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(SoleilTheme.secondaryText)
                .accessibilityHidden(true)
            TextField("搜索", text: $text, prompt: Text(prompt))
                .textFieldStyle(.plain)
                .labelsHidden()
                .focused(isFocused)
                .onKeyPress(.escape) {
                    guard !text.isEmpty else { return .ignored }
                    text = ""
                    return .handled
                }
            if !text.isEmpty {
                Button { text = "" } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .help("清除搜索")
            }
        }
        .font(.callout)
        .padding(.horizontal, 8)
        // Narrow windows take the room from the search box first.
        .frame(minWidth: 90, idealWidth: width(focused), maxWidth: width(focused))
        .frame(height: 28)
        .background(SearchFocusGuardView(focusGuard: focusGuard))
        .onAppear { focusGuard.appeared = Date() }
        .onChange(of: focused) { _, now in
            guard now, !focusGuard.userAsked else { return }
            DispatchQueue.main.async {
                isFocused.wrappedValue = false
                focusGuard.resign()
            }
        }
        .background(shape.fill(Color.primary.opacity(0.06)))
        .overlay(shape.strokeBorder(focused ? SoleilTheme.accent.opacity(0.7) : SoleilTheme.cardBorder, lineWidth: 1))
        .animation(.easeOut(duration: 0.18), value: focused)
    }

    private func width(_ focused: Bool) -> CGFloat {
        isCompact ? (focused ? 200 : 150) : (focused ? 260 : 220)
    }
}

/// The page header's main button: solid accent with a sheen and a light rim, as tall as the search
/// box. `edges` rounds only one
/// side, for the two halves of a split button.
struct HeaderPrimaryButtonStyle: ButtonStyle {
    enum Edges { case both, leading, trailing }
    var edges: Edges = .both

    func makeBody(configuration: Configuration) -> some View {
        HeaderPrimaryBody(configuration: configuration, edges: edges)
    }
}

private struct HeaderPrimaryBody: View {
    let configuration: ButtonStyleConfiguration
    let edges: HeaderPrimaryButtonStyle.Edges
    @Environment(\.isEnabled) private var isEnabled
    @SoleilReduceMotion private var reduceMotion
    @State private var isHovering = false

    var body: some View {
        let r: CGFloat = 7
        let shape = UnevenRoundedRectangle(cornerRadii: RectangleCornerRadii(
            topLeading: edges == .trailing ? 0 : r, bottomLeading: edges == .trailing ? 0 : r,
            bottomTrailing: edges == .leading ? 0 : r, topTrailing: edges == .leading ? 0 : r), style: .continuous)
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .lineLimit(1)
            .foregroundStyle(SoleilTheme.onAccent)
            .padding(.horizontal, edges == .trailing ? 7 : 11)
            .frame(height: 28)
            .background(shape.fill(SoleilTheme.accent))
            // A glass-like sheen and rim. Not tinted glass: macOS fades a glass tint to gray while
            // the window is inactive, and white text on light gray cannot be read.
            .overlay(shape.fill(LinearGradient(colors: [.white.opacity(0.24), .white.opacity(0)],
                                               startPoint: .top, endPoint: .center)))
            .overlay(shape.strokeBorder(.white.opacity(0.28), lineWidth: 0.5))
            .overlay(shape.fill(Color.white.opacity(configuration.isPressed ? 0 : isHovering ? 0.1 : 0)))
            .overlay(shape.fill(Color.black.opacity(configuration.isPressed ? 0.16 : 0)))
            .contentShape(shape)
            .scaleEffect(configuration.isPressed && !reduceMotion && edges == .both ? SoleilMotion.pressScale : 1)
            .opacity(isEnabled ? 1 : 0.45)
            .onHover { isHovering = $0 }
            .animation(SoleilMotion.hover, value: isHovering)
            .animation(SoleilMotion.press(configuration.isPressed), value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == HeaderPrimaryButtonStyle {
    static var headerPrimary: HeaderPrimaryButtonStyle { HeaderPrimaryButtonStyle() }
}

/// The main button with a menu beside it: the left half runs the usual action, the arrow lists
/// the rest.
struct HeaderSplitButton<Items: View>: View {
    let title: String
    var systemImage = "plus"
    let action: () -> Void
    @ViewBuilder let items: () -> Items

    var body: some View {
        HStack(spacing: 1) {
            Button(action: action) { Label(title, systemImage: systemImage) }
                .buttonStyle(HeaderPrimaryButtonStyle(edges: .leading))
            Menu { items() } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(SoleilTheme.onAccent)
            }
            .menuStyle(.button)
            .buttonStyle(HeaderPrimaryButtonStyle(edges: .trailing))
            .menuIndicator(.hidden)
            .accessibilityLabel("更多\(title)方式")
        }
        .fixedSize()
    }
}

/// Keeps the cursor out of a page's search box unless the user put it there (a click in it, ⌘F,
/// 编辑 › 查找 or Tab): AppKit gives a window's first text field the focus when the window opens,
/// and then space, the arrow keys and typing would go to the search instead of the page.
@MainActor
final class SearchFocusGuard {
    fileprivate weak var view: NSView?
    /// When the box appeared; only the first moments are watched (when the window opens), so
    /// VoiceOver and other assistive focus later on is never undone.
    var appeared = Date.distantPast

    /// Whether the focus may stay: asked for by the event being handled, or later than the
    /// window opening.
    var userAsked: Bool {
        guard Date().timeIntervalSince(appeared) < 2 else { return true }
        guard let event = NSApp.currentEvent, let view, let window = view.window else { return false }
        switch event.type {
        case .keyDown:
            return true
        case .leftMouseDown, .leftMouseUp, .rightMouseDown, .otherMouseDown:
            // A click in another window (the menu bar's menus) or in the box itself.
            guard event.window === window else { return true }
            return view.bounds.contains(view.convert(event.locationInWindow, from: nil))
        default:
            return false
        }
    }

    func resign() {
        guard let window = view?.window, let editor = window.firstResponder as? NSTextView, editor.isFieldEditor
        else { return }
        window.makeFirstResponder(nil)
    }
}

private struct SearchFocusGuardView: NSViewRepresentable {
    let focusGuard: SearchFocusGuard
    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        focusGuard.view = view
        return view
    }
    func updateNSView(_ nsView: NSView, context: Context) { focusGuard.view = nsView }
}

/// A rounded bar for a share of something (CPU, memory, a disk): blue, amber over 75%, red over
/// 90%; it slides to a new value instead of jumping.
struct MeterBar: View {
    let fraction: Double?
    var height: CGFloat = 6

    var body: some View {
        let value = min(max(fraction ?? 0, 0), 1)
        Capsule()
            .fill(Color.primary.opacity(0.08))
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Capsule()
                        .fill(MeterBar.color(value))
                        .frame(width: value > 0 ? max(height, proxy.size.width * value) : 0)
                }
            }
            .frame(height: height)
            .animation(.easeOut(duration: 0.3), value: value)
            .accessibilityElement()
            .accessibilityValue(fraction.map { "\(Int(($0 * 100).rounded()))%" } ?? "未知")
    }

    static func color(_ fraction: Double) -> Color {
        fraction > 0.9 ? SoleilTheme.danger : fraction > 0.75 ? SoleilTheme.warning : SoleilTheme.accent
    }
}
