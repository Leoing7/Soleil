import SoleilCore
import SwiftUI
import UniformTypeIdentifiers

/// The file window's location: every folder of the path as a button, the current
/// one in bold; a click beside them (or ⌘L) turns it into a text box for typing a path. A thin
/// amber line under it while the window works as root.
struct PathBreadcrumbBar: View {
    let path: String
    let isEnabled: Bool
    let isRoot: Bool
    let open: (String) -> Void

    @State private var editing = false
    @State private var text = ""
    @FocusState private var fieldFocused: Bool

    private struct Crumb: Hashable {
        let title: String
        let target: String
    }

    private var crumbs: [Crumb] {
        var result = [Crumb(title: "/", target: "/")]
        var current = ""
        for part in path.split(separator: "/") {
            current += "/" + part
            result.append(Crumb(title: String(part), target: current))
        }
        return result
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        ZStack(alignment: .leading) {
            if editing {
                TextField("路径", text: $text)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12, design: .monospaced))
                    .focused($fieldFocused)
                    .onSubmit {
                        editing = false
                        open(text)
                    }
                    .onKeyPress(.escape) {
                        editing = false
                        return .handled
                    }
                    .onChange(of: fieldFocused) { _, focused in
                        if !focused { editing = false }
                    }
                    .onAppear { fieldFocused = true }
            } else {
                ViewThatFits(in: .horizontal) {
                    trail(crumbs)
                    trail(collapsed(keeping: 3))
                    trail(collapsed(keeping: 2))
                    trail(collapsed(keeping: 1))
                }
            }
        }
        .padding(.horizontal, 6)
        .frame(minWidth: 180, idealWidth: 460, maxWidth: 720, minHeight: 26, maxHeight: 26, alignment: .leading)
        .background(shape.fill(Color.primary.opacity(0.06)))
        .overlay(shape.strokeBorder(editing ? SoleilTheme.accent.opacity(0.7) : SoleilTheme.cardBorder, lineWidth: 1))
        .overlay(alignment: .bottom) {
            if isRoot {
                Capsule().fill(SoleilTheme.warning).frame(height: 2).padding(.horizontal, 7)
                    .help("正在以 root 身份管理文件")
            }
        }
        .contentShape(shape)
        .onTapGesture(perform: startEditing)
        .background {
            Button("前往路径", action: startEditing)
                .keyboardShortcut("l", modifiers: .command)
                .opacity(0)
                .frame(width: 0, height: 0)
                .accessibilityHidden(true)
        }
        .animation(.easeOut(duration: 0.14), value: editing)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("路径")
        .accessibilityValue(path)
    }

    private func startEditing() {
        guard isEnabled, !editing else { return }
        text = path
        editing = true
    }

    /// "/" then "…" (a menu of the hidden folders) then the last `keeping` folders.
    private func collapsed(keeping count: Int) -> [Crumb] {
        let all = crumbs
        guard all.count > count + 2 else { return all }
        return [all[0], Crumb(title: "…", target: "")] + all.suffix(count)
    }

    private func trail(_ items: [Crumb]) -> some View {
        HStack(spacing: 1) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, crumb in
                if index > 0 { separator }
                if crumb.target.isEmpty {
                    hiddenFolders(between: items)
                } else {
                    CrumbButton(title: crumb.title, isCurrent: crumb.target == (crumbs.last?.target ?? "/"),
                                isEnabled: isEnabled) { open(crumb.target) }
                }
            }
        }
        .fixedSize()
    }

    private var separator: some View {
        Image(systemName: "chevron.compact.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(SoleilTheme.secondaryText.opacity(0.6))
            .accessibilityHidden(true)
    }

    /// The folders left out of a collapsed path, in a menu.
    private func hiddenFolders(between shown: [Crumb]) -> some View {
        let shownTargets = Set(shown.map(\.target))
        let hidden = crumbs.filter { !shownTargets.contains($0.target) }
        return Menu {
            ForEach(hidden, id: \.target) { crumb in
                Button(crumb.title) { open(crumb.target) }
            }
        } label: {
            Text("…").font(.system(size: 12, weight: .medium))
                .foregroundStyle(SoleilTheme.secondaryText)
                .padding(.horizontal, 5)
                .frame(height: 20)
                .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .disabled(!isEnabled)
        .help("更上层的文件夹")
    }
}

private struct CrumbButton: View {
    let title: String
    let isCurrent: Bool
    let isEnabled: Bool
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                .foregroundStyle(isCurrent ? Color.primary : SoleilTheme.secondaryText)
                .lineLimit(1)
                .padding(.horizontal, 5)
                .frame(height: 20)
                .background(RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(Color.primary.opacity(hovering && isEnabled ? 0.09 : 0)))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .onHover { hovering = $0 }
        .animation(SoleilMotion.hover, value: hovering)
        .help(isCurrent ? "当前文件夹" : "打开 \(title)")
    }
}

/// A transfer's progress: a 5 pt accent bar. Without a known size a soft light runs over the empty
/// track every 1.8 s while Soleil is the active app; a known size just fills, and one light passes
/// over the bar when it is full. Never under Reduce Motion.
struct TransferProgressBar: View {
    let fraction: Double?
    @SoleilReduceMotion private var reduceMotion
    @Environment(\.appearsActive) private var appearsActive
    /// 0 → 1 while the light of a finished transfer passes; nil otherwise.
    @State private var glint: Double?

    var body: some View {
        let value = min(max(fraction ?? 0, 0), 1)
        GeometryReader { proxy in
            let width = proxy.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.08))
                Capsule()
                    .fill(SoleilTheme.accent)
                    .frame(width: fraction == nil ? width : max(5, width * value))
                    .opacity(fraction == nil ? 0.25 : 1)
                    .overlay {
                        if !reduceMotion, fraction == nil {
                            TimelineView(.animation(paused: !appearsActive)) { context in
                                let time = context.date.timeIntervalSinceReferenceDate
                                sweep(width: width, phase: time.truncatingRemainder(dividingBy: 1.8) / 1.8)
                            }
                        } else if let glint {
                            sweep(width: width, phase: glint)
                        }
                    }
                    .clipShape(Capsule())
            }
        }
        .frame(height: 5)
        .animation(.easeOut(duration: 0.3), value: value)
        .onChange(of: value >= 1) { _, full in
            guard full, fraction != nil, !reduceMotion, glint == nil else { return }
            glint = 0
            withAnimation(SoleilMotion.settle(0.52)) { glint = 1 } completion: { glint = nil }
        }
        .accessibilityElement()
        .accessibilityLabel("进度")
        .accessibilityValue(fraction.map { "\(Int(($0 * 100).rounded()))%" } ?? "正在准备")
    }

    private func sweep(width: CGFloat, phase: Double) -> some View {
        let band = max(40, width * 0.3)
        return LinearGradient(colors: [.white.opacity(0), .white.opacity(0.38), .white.opacity(0)],
                              startPoint: .leading, endPoint: .trailing)
            .frame(width: band)
            .offset(x: -band + (width + band) * phase)
            .frame(maxWidth: .infinity, alignment: .leading)
            .allowsHitTesting(false)
    }
}

/// What a drop on a file window will do, shown while something is dragged over it.
enum FileDropAction: Equatable {
    case upload
    case move
    case copyFromOtherHost
    /// A row from a file window, before its source is known.
    case remote
}

struct FileDropOverlay: View {
    let action: FileDropAction
    let folder: String

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        shape.fill(SoleilTheme.accent.opacity(0.06))
            .overlay(shape.strokeBorder(SoleilTheme.accent.opacity(0.85), lineWidth: 2))
            .overlay(alignment: .bottom) {
                HStack(spacing: 8) {
                    Image(systemName: symbol).foregroundStyle(SoleilTheme.accent)
                    Text(message).lineLimit(1).truncationMode(.middle)
                    if let hint {
                        Text(hint)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(Color.primary.opacity(0.08)))
                    }
                }
                .font(.callout.weight(.medium))
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .soleilGlass(in: Capsule())
                .overlay(Capsule().strokeBorder(SoleilTheme.cardBorder, lineWidth: 1))
                .shadow(color: .black.opacity(0.18), radius: 10, y: 4)
                .padding(.bottom, 18)
                .padding(.horizontal, 24)
            }
            .padding(6)
            .allowsHitTesting(false)
    }

    private var folderName: String {
        folder == "/" ? "/" : (folder.split(separator: "/").last.map(String.init) ?? folder)
    }

    private var symbol: String {
        switch action {
        case .upload: "arrow.up.doc"
        case .move, .remote: "folder"
        case .copyFromOtherHost: "arrow.left.arrow.right"
        }
    }

    private var message: String {
        switch action {
        case .upload: "上传到 \(folderName)"
        case .move, .remote: "移到 \(folderName)"
        case .copyFromOtherHost: "从另一台主机复制到 \(folderName)"
        }
    }

    private var hint: String? {
        switch action {
        case .move, .remote: "按住 ⌥ 复制"
        case .upload, .copyFromOtherHost: nil
        }
    }
}

/// The file window's drop target: tells the overlay what the drop will do, then hands the
/// providers over.
struct FileDropDelegate: DropDelegate {
    @Binding var action: FileDropAction?
    let sameHost: ([RemoteFileDrag]) -> Bool
    let perform: ([NSItemProvider], Bool) -> Void

    func validateDrop(info: DropInfo) -> Bool {
        info.hasItemsConforming(to: [RemoteFileDrag.type, .fileURL])
    }

    func dropEntered(info: DropInfo) {
        guard info.hasItemsConforming(to: [RemoteFileDrag.type]) else {
            action = .upload
            return
        }
        action = .remote
        let providers = info.itemProviders(for: [RemoteFileDrag.type])
        let binding = $action
        let check = sameHost
        Task { @MainActor in
            guard let drags = await RemoteFileDrag.load(from: providers), binding.wrappedValue == .remote else { return }
            binding.wrappedValue = check(drags) ? .move : .copyFromOtherHost
        }
    }

    func dropUpdated(info: DropInfo) -> DropProposal? { DropProposal(operation: .copy) }

    func dropExited(info: DropInfo) { action = nil }

    func performDrop(info: DropInfo) -> Bool {
        action = nil
        // Read now: the option key may be up by the time the providers answer.
        let copying = NSEvent.modifierFlags.contains(.option)
        perform(info.itemProviders(for: [RemoteFileDrag.type, .fileURL]), copying)
        return true
    }
}
