import AppKit
import SoleilCore
import SwiftUI

struct RemoteAppGrid: View {
    let programs: [RemoteApp]
    let running: Set<UUID>
    var openInWindow: (() -> Void)?
    let open: (RemoteApp) -> Void
    let openAnother: (RemoteApp) -> Void
    let remove: (RemoteApp) -> Void
    let scan: () -> Void
    let manage: () -> Void
    let close: () -> Void

    @State private var query = ""
    @State private var selected: UUID?
    @State private var columns = 5
    @State private var popoverHoldDeadline: ContinuousClock.Instant?
    @FocusState private var searchFocused: Bool

    private let tileWidth: CGFloat = 88
    private let tileHeight: CGFloat = 96
    private let tileSpacing: CGFloat = 10
    private var isPopover: Bool { openInWindow != nil }
    private var handlesSearchKeys: Bool {
        let editor = NSApp.keyWindow?.firstResponder as? NSTextInputClient
        return RemoteAppGridSelection.handlesSearchKeys(hasMarkedText: editor?.hasMarkedText() == true)
    }

    var body: some View {
        let filtered = RemoteAppGridSelection.filter(programs, query: query)
        let holdDeadline = popoverHoldDeadline
        VStack(alignment: .leading, spacing: 12) {
            if programs.isEmpty {
                emptyGrid
            } else {
                HStack(spacing: 10) {
                    search(filtered)
                    windowButton
                }
                if filtered.isEmpty {
                    Text("没有匹配的程序")
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, minHeight: tileHeight)
                } else {
                    results(filtered)
                }
                HStack {
                    Spacer()
                    Button("扫描…") { perform(scan) }
                    Button("管理…") { perform(manage) }
                }
            }
        }
        .padding(16)
        .frame(width: isPopover ? 520 : nil)
        .onGeometryChange(for: Int.self, of: { geometry in
            max(1, Int((geometry.size.width - 32 + tileSpacing) / (tileWidth + tileSpacing)))
        }, action: { columns = $0 })
        .onChange(of: filtered.map(\.id), initial: true) { _, ids in
            if selected.map(ids.contains) != true { selected = ids.first }
        }
        .onExitCommand {
            if handlesSearchKeys { close() }
        }
        .interactiveDismissDisabled(holdDeadline != nil)
        .task(id: holdDeadline) {
            guard let holdDeadline else { return }
            do { try await Task.sleep(until: holdDeadline, clock: .continuous) } catch { return }
            if popoverHoldDeadline == holdDeadline { popoverHoldDeadline = nil }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            popoverHoldDeadline = nil
        }
        .onDisappear { popoverHoldDeadline = nil }
    }

    private var emptyGrid: some View {
        VStack(alignment: .trailing, spacing: 16) {
            if isPopover { windowButton }
            VStack(spacing: 16) {
                Text("暂无远程程序").font(.headline)
                HStack(spacing: 10) {
                    Button("扫描 Windows 上的程序") { perform(scan) }
                        .buttonStyle(.borderedProminent)
                    Button("手动添加") { perform(manage) }
                }
                .controlSize(.large)
            }
            .padding(.vertical, 20)
            .frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder
    private var windowButton: some View {
        if let openInWindow {
            Button {
                close()
                openInWindow()
            } label: {
                Image(systemName: "arrow.up.right.square")
            }
            .help("在独立窗口中打开")
            .accessibilityLabel("在独立窗口中打开")
        }
    }

    private func search(_ filtered: [RemoteApp]) -> some View {
        TextField("搜索程序", text: $query)
            .textFieldStyle(.roundedBorder)
            .focused($searchFocused)
            .task { searchFocused = true }
            .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow, .return, .escape],
                        phases: [.down, .repeat]) { press in
                guard handlesSearchKeys else { return .ignored }
                switch press.key {
                case .leftArrow where query.isEmpty: move(.left, in: filtered)
                case .rightArrow where query.isEmpty: move(.right, in: filtered)
                case .upArrow: move(.up, in: filtered)
                case .downArrow: move(.down, in: filtered)
                case .return where press.phase == .down:
                    activateSelected(in: filtered, keepOpen: press.modifiers.contains(.option))
                case .return: break
                case .escape: close()
                default: return .ignored
                }
                return .handled
            }
    }

    private func results(_ filtered: [RemoteApp]) -> some View {
        let rows = min(4, (filtered.count + columns - 1) / columns)
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVGrid(columns: Array(repeating: GridItem(.fixed(tileWidth), spacing: tileSpacing),
                                          count: columns), spacing: tileSpacing) {
                    ForEach(filtered) { program in
                        tile(program).id(program.id)
                    }
                }
                .frame(maxWidth: .infinity)
            }
            .frame(height: isPopover ? CGFloat(rows) * tileHeight + CGFloat(rows - 1) * tileSpacing : nil)
            .onChange(of: selected) { _, id in
                if let id { proxy.scrollTo(id) }
            }
        }
    }

    private func tile(_ app: RemoteApp) -> some View {
        let name = app.displayName.isEmpty ? "未命名程序" : app.displayName
        let isRunning = running.contains(app.id)
        let isSelected = selected == app.id
        return Button {
            selected = app.id
            let modifiers = NSApp.currentEvent?.modifierFlags ?? NSEvent.modifierFlags
            activate(app, keepOpen: modifiers.contains(.option))
        } label: {
            VStack(spacing: 3) {
                RemoteAppIcon(data: app.icon, size: 48)
                Circle()
                    .fill(isRunning ? Color.primary.opacity(0.65) : Color.clear)
                    .frame(width: 4, height: 4)
                Text(name)
                    .font(.caption)
                    .multilineTextAlignment(.center)
                    .lineLimit(2, reservesSpace: true)
                    .frame(maxWidth: .infinity)
            }
            .padding(.horizontal, 4)
            .frame(width: tileWidth, height: tileHeight)
            .background(isSelected ? SoleilTheme.accent.opacity(0.18) : .clear,
                        in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(name)
        .accessibilityValue(isRunning ? "运行中" : "")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .help(name)
        .contextMenu {
            Button("打开") { activate(app, keepOpen: false) }
            if isRunning { Button("再开一个") { perform { openAnother(app) } } }
            Button("从列表移除", role: .destructive) { remove(app) }
        }
    }

    private func move(_ direction: RemoteAppGridSelection.Direction, in programs: [RemoteApp]) {
        selected = RemoteAppGridSelection.move(direction, from: selected, in: programs, columns: columns)
    }

    private func activateSelected(in programs: [RemoteApp], keepOpen: Bool) {
        if let app = programs.first(where: { $0.id == selected }) ?? programs.first {
            activate(app, keepOpen: keepOpen)
        }
    }

    private func activate(_ app: RemoteApp, keepOpen: Bool) {
        if isPopover {
            // Opening a program can activate the separate session helper.
            if keepOpen {
                popoverHoldDeadline = ContinuousClock.now.advanced(by: .milliseconds(1500))
            } else {
                close()
            }
        }
        open(app)
    }

    private func perform(_ action: () -> Void) {
        if isPopover { close() }
        action()
    }
}

struct RemoteAppGridWindow: View {
    let profileID: UUID
    let library: DeviceListViewModel
    let coordinator: SessionCoordinator
    let scans: RemoteAppScans
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        if let profile = library.profile(id: profileID) {
            RemoteAppGrid(programs: profile.remoteApps,
                          running: coordinator.runningRemoteAppIDs(profile.remoteApps, on: profileID),
                          open: { coordinator.openOrActivateRemoteApp($0, on: profileID) },
                          openAnother: { coordinator.openRemoteApp($0, on: profileID) },
                          remove: { coordinator.removeRemoteApp($0, from: profileID) },
                          scan: { scans.show(profileID) },
                          manage: {
                              openWindow(id: AppDelegate.mainWindowID)
                              coordinator.manageRemoteApps(profileID)
                          },
                          close: { dismiss() })
                .frame(minWidth: 320, minHeight: 250)
                .background(SoleilTheme.canvasBackground)
                .navigationTitle("\(profile.name) · 远程程序")
        } else {
            ContentUnavailableView("设备已移除", systemImage: "desktopcomputer")
                .frame(minWidth: 320, minHeight: 250)
        }
    }
}
