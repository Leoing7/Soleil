import SoleilCore
import SwiftUI

/// The main window's one sidebar: 设备, the windows in use (活动会话), then the SSH tools.
struct MainSidebar: View {
    let appDelegate: AppDelegate
    @Binding var page: MainPage

    private var library: DeviceListViewModel { appDelegate.library }
    private var coordinator: SessionCoordinator { appDelegate.coordinator }

    var body: some View {
        List(selection: Binding<MainPage?>(get: { page }, set: { if let new = $0 { page = new } })) {
            Section("设备") {
                row(.devices, badge: library.count(in: .all))
                row(.sshHosts, badge: appDelegate.sshTool.records.count)
            }
            ActiveSessionsSection(appDelegate: appDelegate)
            Section("工具") {
                ForEach(MainPage.tools) { item in
                    row(item, badge: item == .tunnels ? appDelegate.tunnels.activeCount : 0)
                }
            }
        }
        .listStyle(.sidebar)
        .animation(SoleilMotion.layout, value: hasActiveSessions)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            HStack(spacing: 4) {
                SidebarFooterButton(title: "快速连接", symbol: "bolt.horizontal", shortcut: "⌘K") {
                    appDelegate.quickConnect.isPresented = true
                }
                Spacer(minLength: 0)
                SidebarFooterButton(title: "设置", symbol: "gearshape", shortcut: "⌘,") { openSettings() }
            }
            .soleilGlassGroup()
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
        }
    }

    @Environment(\.openSettings) private var openSettings

    /// Whether 活动会话 is shown, so it slides in and out.
    private var hasActiveSessions: Bool {
        !coordinator.sidebarSessionProfiles.isEmpty || !appDelegate.remoteHosts.screenSharingTunnels.isEmpty
            || appDelegate.terminals.windows.values.contains { !$0.tabs.isEmpty }
            || appDelegate.sshTool.openFileWindows.values.contains { !$0.isEmpty }
    }

    private func row(_ item: MainPage, badge: Int) -> some View {
        Label(item.title, systemImage: item.symbol)
            .badge(badge)
            .tag(item)
    }
}

/// A round glass icon button at the foot of the sidebar; the tooltip names it and its shortcut.
private struct SidebarFooterButton: View {
    let title: String
    let symbol: String
    let shortcut: String
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(hovering ? Color.primary : SoleilTheme.secondaryText)
                .frame(width: 30, height: 30)
                .soleilGlass(in: Circle(), interactive: true)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .animation(SoleilMotion.hover, value: hovering)
        .help("\(title)（\(shortcut)）")
        .accessibilityLabel(title)
    }
}

/// 活动会话: remote desktop sessions, screen sharing, terminal windows and file windows. Rows switch to
/// their window; the section stays whichever page is shown.
private struct ActiveSessionsSection: View {
    let appDelegate: AppDelegate

    private var coordinator: SessionCoordinator { appDelegate.coordinator }
    private var terminals: TerminalWorkspace { appDelegate.terminals }

    private var activeProfiles: [(ConnectionProfile, SessionStatus)] {
        coordinator.sidebarSessionProfiles.compactMap { profile in
            coordinator.status(of: profile.id).map { (profile, $0) }
        }
    }

    private var terminalWindows: [TerminalWindowModel] {
        terminals.windows.values.filter { !$0.tabs.isEmpty }.sorted { $0.order < $1.order }
    }

    private var fileWindows: [(alias: String, keys: [SSHFileWindowKey])] {
        appDelegate.sshTool.openFileWindows.filter { !$0.value.isEmpty }
            .sorted { $0.key.localizedStandardCompare($1.key) == .orderedAscending }
            .map { ($0.key, $0.value) }
    }

    private var isEmpty: Bool {
        activeProfiles.isEmpty && (appDelegate.remoteHosts.screenSharingTunnels.isEmpty)
            && terminalWindows.isEmpty && fileWindows.isEmpty
    }

    var body: some View {
        if !isEmpty {
            Section("活动会话") {
                ForEach(activeProfiles, id: \.0.id) { profile, status in
                    rdpRow(profile, status)
                }
                ScreenSharingTunnelRows(hosts: appDelegate.remoteHosts, library: appDelegate.library)
                ForEach(terminalWindows) { window in
                    terminalRow(window)
                }
                ForEach(fileWindows, id: \.alias) { item in
                    windowRow(symbol: "folder", title: item.alias,
                              detail: item.keys.count > 1 ? "\(item.keys.count) 个文件窗口" : "文件") {
                        // The host's first window if it is open, else one that is.
                        let key = item.keys.first { $0.window == nil } ?? item.keys[0]
                        appDelegate.showSSHFileWindowKey?(key)
                    }
                }
            }
        }
    }

    private func rdpRow(_ profile: ConnectionProfile, _ status: SessionStatus) -> some View {
        Button {
            coordinator.bringToFront(profile.id)
        } label: {
            HStack(spacing: 8) {
                Circle()
                    .fill(SoleilTheme.statusColor(status))
                    .frame(width: 8, height: 8)
                Text(profile.name)
                    .lineLimit(1)
                if let route = coordinator.activeRoute(for: profile.id) {
                    Image(systemName: route.mode == .sshTunnel ? "lock" : "network")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.secondaryText)
                        .help(route.name)
                }
                Spacer(minLength: 4)
                SidebarSessionClock(progress: coordinator.progress(for: profile),
                                    connectedSince: coordinator.connectedSince(profile.id))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("\(coordinator.progress(for: profile)?.title ?? status.title)：\(profile.endpoint)，点按切换到会话窗口")
        .contextMenu {
            if let input = coordinator.inputStatus(for: profile.id) {
                Text(input.detail)
                Divider()
            }
            Button("切换到会话窗口") { coordinator.bringToFront(profile.id) }
            Button("断开连接") { coordinator.disconnect(profile.id) }
        }
    }

    private func terminalRow(_ window: TerminalWindowModel) -> some View {
        let aliases = window.tabs.flatMap(\.panes).map(\.alias)
        var unique: [String] = []
        for alias in aliases where !unique.contains(alias) { unique.append(alias) }
        let detail = window.tabs.count > 1 ? "\(window.tabs.count) 个标签" : "终端"
        return windowRow(symbol: "terminal", title: unique.joined(separator: "、"), detail: detail) {
            if let pane = window.selectedTab?.focusedPane { terminals.focus(pane) }
        }
        .contextMenu {
            ForEach(window.tabs) { tab in
                if let pane = tab.focusedPane {
                    Button(pane.title == pane.alias ? pane.alias : "\(pane.title) · \(pane.alias)") { terminals.focus(pane) }
                }
            }
        }
    }

    private func windowRow(symbol: String, title: String, detail: String,
                           action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: symbol)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .frame(width: 14)
                Text(title).lineLimit(1)
                Spacer(minLength: 4)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("切换到这个窗口")
    }
}

/// A row of pills that filter the content (全部 / 最近 / 在线) in a glass track; the selection is a
/// lighter pill that slides between them.
struct FilterPills<Item: Hashable>: View {
    let items: [Item]
    @Binding var selection: Item
    let title: (Item) -> String
    var count: ((Item) -> Int)? = nil
    @Namespace private var pill
    @SoleilReduceMotion private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    init(items: [Item], selection: Binding<Item>, title: KeyPath<Item, String>, count: ((Item) -> Int)? = nil) {
        self.items = items
        _selection = selection
        self.title = { $0[keyPath: title] }
        self.count = count
    }

    var body: some View {
        HStack(spacing: 0) {
            track
            Spacer(minLength: 0)
        }
    }

    private var track: some View {
        HStack(spacing: 2) {
            ForEach(items, id: \.self) { item in
                let on = item == selection
                Button {
                    withAnimation(reduceMotion ? nil : SoleilMotion.spring) { selection = item }
                } label: {
                    HStack(spacing: 5) {
                        Text(title(item))
                        if let count {
                            Text("\(count(item))")
                                .monospacedDigit()
                                .foregroundStyle(on ? .primary : .secondary)
                        }
                    }
                    .font(.callout.weight(on ? .semibold : .regular))
                    .foregroundStyle(on ? Color.primary : SoleilTheme.secondaryText)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
                    .background {
                        if on {
                            Capsule()
                                .fill(colorScheme == .dark ? Color.white.opacity(0.16) : Color.white)
                                .shadow(color: .black.opacity(colorScheme == .dark ? 0 : 0.1), radius: 2, y: 1)
                                .matchedGeometryEffect(id: "pill", in: pill)
                        }
                    }
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .soleilGlass(in: Capsule())
    }
}

/// "2/4 · 0:07" while connecting; Y7: the connected time.
private struct SidebarSessionClock: View {
    let progress: ConnectionProgress?
    let connectedSince: Date?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Group {
                if let progress {
                    Text("\(progress.number)/\(progress.steps.count) · "
                         + ElapsedFormat.clock(from: progress.startedAt, to: context.date))
                } else if let connectedSince {
                    Text(ElapsedFormat.clock(from: connectedSince, to: context.date))
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(SoleilTheme.secondaryText)
        }
    }
}

