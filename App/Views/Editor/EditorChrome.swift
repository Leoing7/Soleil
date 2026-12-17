import AppKit
import SoleilCore
import SwiftUI

// The editor's path preview and the red messages under the fields. P7: its page
// sidebar with error and change dots, and its fold-outs.

/// One line per enabled route: 本机 → SSH mini.local:22 → 127.0.0.1:3389.
struct EditorPathPreview: View {
    let profile: ConnectionProfile

    var body: some View {
        let routes = profile.effectiveRoutes.filter(\.enabled)
        VStack(alignment: .leading, spacing: 3) {
            if routes.isEmpty {
                Text("没有启用的路线")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            ForEach(routes) { route in
                HStack(spacing: 6) {
                    if !profile.routes.isEmpty {
                        RouteTag(text: route.name.isEmpty ? route.mode.title : route.name)
                    }
                    RouteHopChips(hops: Self.hops(route, in: profile))
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("连接路径：\(Self.path(route, in: profile))")
            }
        }
        .font(.callout)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    static func path(_ route: Route, in profile: ConnectionProfile) -> String {
        hops(route, in: profile).joined(separator: " → ")
    }

    static func hops(_ route: Route, in profile: ConnectionProfile) -> [String] {
        var hops = ["本机"]
        if route.mode == .sshTunnel {
            let tunnel = profile.tunnel
            hops += tunnel.jumpHosts.split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
                .map { "跳板机 \($0)" }
            let host = tunnel.host.trimmingCharacters(in: .whitespaces)
            // Without a port, ssh takes the one from ~/.ssh/config (else 22).
            hops.append("SSH " + (host.isEmpty ? "（未填写）" : host + (tunnel.port.map { ":\($0)" } ?? "")))
        }
        let host = route.host.trimmingCharacters(in: .whitespaces)
        if host.isEmpty {
            hops.append("（未填写地址）")
        } else {
            hops.append(host.contains(":") && !host.hasPrefix("[") ? "[\(host)]:\(route.port)" : "\(host):\(route.port)")
        }
        return hops
    }
}

/// 本机 → SSH mini:22 → 192.168.1.10:3389 as monospaced capsules; the last one (the remote
/// desktop) in the accent colour.
private struct RouteHopChips: View {
    let hops: [String]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            chips(truncating: false)
            chips(truncating: true)
        }
    }

    private func chips(truncating: Bool) -> some View {
        HStack(spacing: 5) {
            ForEach(Array(hops.enumerated()), id: \.offset) { index, hop in
                if index > 0 {
                    Image(systemName: "arrow.right")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(SoleilTheme.secondaryText)
                }
                let last = index == hops.count - 1
                Text(hop)
                    .font(.system(size: 11.5, weight: last ? .semibold : .medium, design: .monospaced))
                    .foregroundStyle(last ? SoleilTheme.accent : Color.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(last ? SoleilTheme.accent.opacity(0.14) : Color.primary.opacity(0.07)))
                    .fixedSize(horizontal: !truncating, vertical: false)
                    .textSelection(.enabled)
            }
        }
    }
}

/// The device icons as a grid of badges, each in the colour the device would get with it.
struct DeviceIconGrid: View {
    @Binding var draft: ConnectionProfile

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 66), spacing: 6)], spacing: 6) {
            ForEach(DeviceIconCatalog.all) { icon in
                tile(icon)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("图标")
    }

    private func tile(_ icon: DeviceIcon) -> some View {
        let chosen = draft.iconID == icon.id
        var preview = draft
        preview.iconID = icon.id
        return Button {
            draft.iconID = icon.id
        } label: {
            VStack(spacing: 4) {
                MachineAvatar(device: preview, size: 30)
                Text(icon.title)
                    .font(.caption2)
                    .foregroundStyle(chosen ? Color.primary : SoleilTheme.secondaryText)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(chosen ? SoleilTheme.accent.opacity(0.12) : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(chosen ? SoleilTheme.accent.opacity(0.8) : Color.clear, lineWidth: 1.5))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(icon.title)
        .accessibilityLabel(icon.title)
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .animation(SoleilMotion.hover, value: chosen)
    }
}

/// The editor's pages down the left, each with a dot: red when the page has an error,
/// small and grey when it differs from a new device's settings. Drawn rows rather than a
/// sidebar List, whose selection material does not render inside a sheet.
struct EditorSidebar: View {
    @Binding var selection: EditorSection
    let errors: Set<EditorSection>
    let changed: Set<EditorSection>
    @State private var hovered: EditorSection?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(EditorSection.allCases.filter { $0 != .remoteApps || BetaFeatures.remotePrograms },
                        id: \.self) { section in
                    row(section)
                }
            }
            .padding(8)
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private func row(_ section: EditorSection) -> some View {
        let selected = section == selection
        let hasError = errors.contains(section)
        let isChanged = changed.contains(section)
        return Button {
            selection = section
        } label: {
            HStack(spacing: 7) {
                Image(systemName: section.symbol)
                    .foregroundStyle(selected ? SoleilTheme.accent : SoleilTheme.secondaryText)
                    .frame(width: 18)
                Text(section.title)
                    .fontWeight(selected ? .semibold : .regular)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Circle()
                    .fill(hasError ? SoleilTheme.danger : SoleilTheme.secondaryText)
                    .frame(width: hasError ? 7 : 5, height: hasError ? 7 : 5)
                    .opacity(hasError || isChanged ? 1 : 0)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(selected ? SoleilTheme.accent.opacity(0.16) : Color.primary.opacity(hovered == section ? 0.06 : 0))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { inside in
            if inside { hovered = section } else if hovered == section { hovered = nil }
        }
        .animation(SoleilMotion.hover, value: selected)
        .animation(SoleilMotion.hover, value: hovered)
        .help(hasError ? "这一页有需要修改的地方" : isChanged ? "这一页改过默认设置" : "")
        .accessibilityLabel(section.title + (hasError ? "，有错误" : isChanged ? "，已修改" : ""))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

extension EditorSection {
    var symbol: String {
        switch self {
        case .connection: "network"
        case .display: "display"
        case .input: "keyboard"
        case .remoteApps: "macwindow.on.rectangle"
        case .devices: "folder"
        case .sshOps: "terminal"
        case .securityNetwork: "lock.shield"
        case .diagnostics: "stethoscope"
        }
    }
}

/// Whether a fold-out is open, and whether it holds a problem (then it stays open).
struct FoldState {
    var isExpanded: Binding<Bool>
    var hasIssue: Bool

    static let open = FoldState(isExpanded: .constant(true), hasIssue: false)
}

/// A low-traffic part of a page, closed by default, with a grey summary on its title row.
struct FoldedSection<Content: View>: View {
    let title: String
    let summary: String
    let fold: FoldState
    @ViewBuilder let content: () -> Content

    init(_ title: String, summary: String, fold: FoldState,
         @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.summary = summary
        self.fold = fold
        self.content = content
    }

    private var isOpen: Bool { fold.isExpanded.wrappedValue || fold.hasIssue }

    // Our own title row rather than DisclosureGroup: the whole row toggles, and the contents
    // are ordinary form rows.
    var body: some View {
        Section {
            Button {
                withAnimation(SoleilMotion.layout) { fold.isExpanded.wrappedValue = !isOpen }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(SoleilTheme.secondaryText)
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                        .frame(width: 12)
                    Text(title)
                    Spacer()
                    Text(summary)
                        .foregroundStyle(fold.hasIssue ? SoleilTheme.danger : SoleilTheme.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(fold.hasIssue ? "有需要修改的项" : isOpen ? "收起" : "展开")
            .accessibilityLabel("\(title)，\(summary)")
            .accessibilityValue(isOpen ? "已展开" : "已收起")
            if isOpen { content() }
        }
    }
}

/// A field's problems, in red under it.
struct FieldIssue: View {
    let issues: [ValidationIssue]

    var body: some View {
        ForEach(issues, id: \.self) { issue in
            Label(issue.message, systemImage: "exclamationmark.circle")
                .font(.caption)
                .foregroundStyle(SoleilTheme.danger)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Which problems show where. For a new device the "please fill in" ones stay in the footer
/// only, so an empty form does not open in red.
struct EditorIssues {
    let all: [ValidationIssue]
    let isNew: Bool

    var shown: [ValidationIssue] { all.filter { !isNew || !Self.isEmptyField($0) } }

    var name: [ValidationIssue] { pick(.emptyName, .containsNewline(field: "显示名称")) }
    var username: [ValidationIssue] { pick(.emptyUsername, .containsNewline(field: "用户名")) }
    /// The address and port of a device without a route list.
    var host: [ValidationIssue] { pick(.emptyHost, .invalidHost, .containsNewline(field: "主机地址")) }
    var port: [ValidationIssue] { pick(.invalidPort) }
    var sshHost: [ValidationIssue] { pick(.emptySSHHost, .invalidSSHField("SSH 主机")) }
    var sshPort: [ValidationIssue] { pick(.invalidSSHPort) }
    var sshUsername: [ValidationIssue] { pick(.invalidSSHField("SSH 用户名")) }
    var jumpHosts: [ValidationIssue] { pick(.invalidSSHField("跳板机")) }
    var mac: [ValidationIssue] { pick(.emptyWakeMAC, .invalidWakeMAC) }
    var wakeAdvanced: [ValidationIssue] { pick(.invalidWakeBroadcast, .invalidWakePort) }
    var remoteProcessName: [ValidationIssue] { pick(.invalidRemoteProcessName) }
    var remoteSetting: [ValidationIssue] {
        shown.filter { if case .invalidRemoteSetting = $0 { true } else { false } }
    }
    var extraArguments: [ValidationIssue] {
        shown.filter {
            if case .extraArguments = $0 { return true }
            return $0 == .containsNewline(field: "附加参数")
        }
    }

    func routeAddress(_ route: Route) -> [ValidationIssue] {
        route.validationIssues().filter { $0 == .emptyHost || $0 == .invalidHost }
            .filter { !isNew || !Self.isEmptyField($0) }
    }

    func routePort(_ route: Route) -> [ValidationIssue] {
        route.validationIssues().filter { $0 == .invalidPort }
    }

    var sectionsWithErrors: Set<EditorSection> { Set(shown.map(EditorSection.init(issue:))) }

    func has(_ fold: EditorFold) -> Bool { shown.contains { EditorFold(issue: $0) == fold } }

    private func pick(_ wanted: ValidationIssue...) -> [ValidationIssue] {
        shown.filter { wanted.contains($0) }
    }

    private static func isEmptyField(_ issue: ValidationIssue) -> Bool {
        switch issue {
        case .emptyName, .emptyHost, .emptyUsername, .emptySSHHost, .noEnabledRoutes: true
        default: false
        }
    }
}

/// Lets the user resize the sheet's window (SwiftUI sheets on macOS have a fixed size) and
/// opens it at the size it had last time.
struct ResizableSheetWindow: NSViewRepresentable {
    let initialSize: CGSize

    func makeNSView(context: Context) -> NSView { Probe(initialSize: initialSize) }
    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class Probe: NSView {
        let initialSize: CGSize
        private var applied = false

        init(initialSize: CGSize) {
            self.initialSize = initialSize
            super.init(frame: .zero)
        }

        required init?(coder: NSCoder) { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let window else { return }
            window.styleMask.insert(.resizable)
            guard !applied else { return }
            applied = true
            let size = initialSize
            DispatchQueue.main.async { [weak window] in
                guard let window else { return }
                let minimum = window.contentMinSize
                window.setContentSize(NSSize(width: max(size.width, minimum.width),
                                             height: max(size.height, minimum.height)))
            }
        }
    }
}

#if DEBUG
#Preview("线路预览") {
    VStack(alignment: .leading, spacing: 16) {
        EditorPathPreview(profile: PreviewData.routedProfile)
        EditorPathPreview(profile: PreviewData.profiles[0])
    }
    .padding()
    .frame(width: 560, alignment: .leading)
}
#endif
