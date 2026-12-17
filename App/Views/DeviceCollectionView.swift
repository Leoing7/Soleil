import AppKit
import SoleilCore
import SwiftUI

/// Per-device actions, shared by the grid, the list and their menus.
struct DeviceActions {
    var connect: (UUID) -> Void
    var edit: (UUID) -> Void
    var duplicate: (UUID) -> Void
    var disconnect: (UUID) -> Void
    var delete: (UUID) -> Void
    /// Opens the SFTP window of the connection's SSH server.
    var browseFiles: (UUID) -> Void
    /// Files dropped on a card: upload them to the SSH server's Downloads folder.
    var uploadFiles: (UUID, [URL]) -> Void
    var wake: (UUID) -> Void = { _ in }
    var canWake: (UUID) -> Bool = { _ in false }
    var performanceMonitor: (UUID) -> Void = { _ in }
    var history: (UUID) -> Void = { _ in }
    var diagnose: (UUID) -> Void = { _ in }
    var exportDiagnostics: (UUID) -> Void = { _ in }
    var usesPowerQuality: (UUID) -> Bool = { _ in false }
    var powerQualityReconnectNotice: (UUID) -> String? = { _ in nil }
    var reconnectForPowerQuality: (UUID) -> Void = { _ in }
    /// Host info, power and rescue (W, Z).
    var remote = RemoteMenuActions()
    /// "导出为 .rdp 文件…".
    var exportRDP: (UUID) -> Void = { _ in }
    /// The device's RemoteApp programs; nil where it is not Windows.
    var remoteApps: (UUID) -> [RemoteApp]? = { _ in nil }
    var openRemoteApp: (UUID, RemoteApp) -> Void = { _, _ in }
    var openOrActivateRemoteApp: (UUID, RemoteApp) -> Void = { _, _ in }
    var runningRemoteAppIDs: (UUID, [RemoteApp]) -> Set<UUID> = { _, _ in [] }
    var removeRemoteApp: (UUID, RemoteApp) -> Void = { _, _ in }
    var manageRemoteApps: (UUID) -> Void = { _ in }
    /// "扫描 Windows 上的程序…" (`RemoteAppScans`).
    var scanRemoteApps: (UUID) -> Void = { _ in }
    /// The device's Mac programs (crop mode); nil where it is not a Mac.
    var macApps: (UUID) -> [MacApp]? = { _ in nil }
    var openMacApp: (UUID, MacApp) -> Void = { _, _ in }
    /// "扫描 Mac 上的程序…" (`MacAppScans`).
    var scanMacApps: (UUID) -> Void = { _ in }
    var prewarmSSH: (UUID, Bool) -> Void = { _, _ in }
    /// Several selected devices (`DeviceBatch`); deletion asks once for all.
    var connectMany: ([UUID]) -> Void = { _ in }
    var wakeMany: ([UUID]) -> Void = { _ in }
    var deleteMany: ([UUID]) -> Void = { _ in }
    /// The device's SSH host in the SSH tool (same machine), for 终端 on the card.
    var sshAlias: (UUID) -> String? = { _ in nil }
    var openTerminal: (String) -> Void = { _ in }
    /// Space / ⌥⌘I: show or hide the inspector.
    var toggleInspector: () -> Void = {}
}

struct DeviceCollectionView: View {
    let profiles: [ConnectionProfile]
    let layout: DeviceLayout
    @Binding var selection: Set<UUID>
    let status: (UUID) -> SessionStatus?
    var activeRoute: (UUID) -> Route? = { _ in nil }
    var activeLaunchProfile: (UUID) -> ConnectionProfile? = { _ in nil }
    var reachability: (UUID) -> DeviceReachability? = { _ in nil }
    var transferSummary: (UUID) -> String? = { _ in nil }
    /// The steps of a connection in progress; Y2: connected time and live rates.
    var progress: (UUID) -> ConnectionProgress? = { _ in nil }
    var connectedSince: (UUID) -> Date? = { _ in nil }
    var liveRates: (UUID) -> LiveRates? = { _ in nil }
    var wakeNotice: (UUID) -> String? = { _ in nil }
    let actions: DeviceActions

    /// Where a ⇧-click range starts.
    @State private var selectionAnchor: UUID?
    /// The grid's width, for how many cards fit in a row (arrow keys).
    @State private var gridWidth: CGFloat = 0
    @State private var gridPage = 0
    /// The card to bring into view once a page change has been drawn (arrow keys across pages).
    @State private var pageScrollTarget: UUID?

    private var gridPaging: Paging {
        Paging(total: profiles.count, size: Paging.gridSize, requested: gridPage)
    }

    private var gridProfiles: ArraySlice<ConnectionProfile> { profiles.page(gridPaging) }

    var body: some View {
        ZStack {
            switch layout {
            case .grid: grid.transition(.opacity)
            case .list: list.transition(.opacity)
            }
        }
        .animation(SoleilMotion.layout, value: layout)
    }

    // MARK: Grid

    private var grid: some View {
        VStack(spacing: 0) {
            gridScroll
            PageBar(page: $gridPage, paging: gridPaging)
        }
    }

    private var gridScroll: some View {
        ScrollViewReader { proxy in
        ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: SoleilTheme.cardMinWidth), spacing: SoleilTheme.cardSpacing)],
                      spacing: SoleilTheme.cardSpacing) {
                ForEach(Array(gridProfiles.enumerated()), id: \.element.id) { index, profile in
                    DeviceCard(profile: profile,
                               status: status(profile.id),
                               activeRoute: activeRoute(profile.id),
                               launchProfile: activeLaunchProfile(profile.id),
                               reachability: reachability(profile.id),
                               transferSummary: transferSummary(profile.id),
                               progress: progress(profile.id),
                               connectedSince: connectedSince(profile.id),
                               liveRates: liveRates(profile.id),
                               wakeNotice: wakeNotice(profile.id),
                               isSelected: selection.contains(profile.id),
                               actions: actions)
                        .modifier(StaggeredEntrance(page: "devices", index: index))
                        .id(profile.id)
                        .onTapGesture(count: 2) { actions.connect(profile.id) }
                        .simultaneousGesture(TapGesture().onEnded { click(profile.id) })
                        .contextMenu { menu(for: profile) }
                }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { gridWidth = $0 }
            .padding(SoleilTheme.gridPadding)
        }
        .onChange(of: gridPaging.page) {
            // The view stays (so it keeps the keyboard focus); only its content moves.
            if let target = pageScrollTarget {
                pageScrollTarget = nil
                proxy.scrollTo(target)
            } else if let first = gridProfiles.first?.id {
                proxy.scrollTo(first, anchor: .top)
            }
        }
        .onChange(of: Set(profiles.map(\.id))) { showSelectionPage() }
        .contentShape(Rectangle())
        .onTapGesture { selection = [] }
        .focusable()
        .focusEffectDisabled()
        .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow]) { press in
            moveInGrid(press.key, proxy)
        }
        .onKeyPress(.return) {
            guard !selectedIDs.isEmpty else { return .ignored }
            open(selectedIDs)
            return .handled
        }
        .onKeyPress(.space) {
            actions.toggleInspector()
            return .handled
        }
        .onDeleteCommand(perform: deleteSelection)
        }
    }

    /// Arrow keys: ← → through the cards in order, ↑ ↓ to the same column a row away. The selection
    /// becomes that one card.
    private func moveInGrid(_ key: KeyEquivalent, _ proxy: ScrollViewProxy) -> KeyPress.Result {
        guard let direction = GridNavigation.Direction(key) else { return .ignored }
        let columns = GridNavigation.columns(width: gridWidth, minimum: SoleilTheme.cardMinWidth,
                                             spacing: SoleilTheme.cardSpacing)
        let current = selectionAnchor.flatMap { selection.contains($0) ? $0 : nil } ?? selectedIDs.first
        guard let next = GridNavigation.target(from: current, sections: [profiles.map(\.id)],
                                               columns: columns, direction: direction) else { return .ignored }
        selection = [next]
        selectionAnchor = next
        let page = profiles.firstIndex { $0.id == next }.map(gridPaging.page(containing:)) ?? gridPaging.page
        if page != gridPaging.page {
            pageScrollTarget = next
            gridPage = page
        } else {
            withAnimation(SoleilMotion.spring) { proxy.scrollTo(next) }
        }
        return .handled
    }

    /// After a search, filter or a device added or removed: the page with the selected card, else
    /// the first page.
    private func showSelectionPage() {
        let index = selectedIDs.first.flatMap { id in profiles.firstIndex { $0.id == id } }
        gridPage = index.map(gridPaging.page(containing:)) ?? 0
    }

    /// The selection in display order.
    private var selectedIDs: [UUID] {
        profiles.map(\.id).filter(selection.contains)
    }

    /// ⌘-click adds or removes one card, ⇧-click adds the range from the last clicked card.
    private func click(_ id: UUID) {
        // The click's own flags: the live key state can miss modifiers of the event being handled.
        let flags = NSApp.currentEvent?.modifierFlags ?? NSEvent.modifierFlags
        if flags.contains(.command) {
            if selection.contains(id) { selection.remove(id) } else { selection.insert(id) }
            selectionAnchor = id
        } else if flags.contains(.shift), let anchor = selectionAnchor,
                  let from = profiles.firstIndex(where: { $0.id == anchor }),
                  let to = profiles.firstIndex(where: { $0.id == id }) {
            selection.formUnion(profiles[min(from, to)...max(from, to)].map(\.id))
        } else {
            selection = [id]
            selectionAnchor = id
        }
    }

    /// One device connects (or comes to the front); several connect one after another.
    private func open(_ ids: [UUID]) {
        if ids.count == 1 { actions.connect(ids[0]) } else { actions.connectMany(ids) }
    }

    private func deleteSelection() {
        let ids = selectedIDs
        guard !ids.isEmpty, ids.allSatisfy({ status($0) == nil }) else { return }
        actions.deleteMany(ids)
    }

    @ViewBuilder
    private func menu(for profile: ConnectionProfile) -> some View {
        if selection.count > 1 && selection.contains(profile.id) {
            DeviceBatchMenuItems(ids: selectedIDs, status: status, actions: actions)
        } else {
            DeviceMenuItems(id: profile.id, status: status(profile.id),
                            canBrowseFiles: profile.tunnel.isConfigured, actions: actions)
        }
    }

    // MARK: List

    private var list: some View {
        DeviceTable(rows: profiles.map { profile in
            DeviceTableRow(profile: profile, status: status(profile.id), activeRoute: activeRoute(profile.id),
                           launch: activeLaunchProfile(profile.id), reachability: reachability(profile.id),
                           progress: progress(profile.id), connectedSince: connectedSince(profile.id),
                           rates: liveRates(profile.id), wakeNotice: wakeNotice(profile.id))
        }, selection: $selection, actions: actions) { ids in
            if ids.count > 1 {
                DeviceBatchMenuItems(ids: profiles.map(\.id).filter(ids.contains), status: status, actions: actions)
            } else if let id = ids.first {
                DeviceMenuItems(id: id, status: status(id),
                                canBrowseFiles: profiles.first { $0.id == id }?.tunnel.isConfigured ?? false,
                                actions: actions)
            }
        } open: { ids in
            open(profiles.map(\.id).filter(ids.contains))
        }
        .onKeyPress(.space) {
            actions.toggleInspector()
            return .handled
        }
        .onDeleteCommand(perform: deleteSelection)
    }
}

struct DeviceMenuItems: View {
    let id: UUID
    let status: SessionStatus?
    /// An SSH server is set for the connection.
    let canBrowseFiles: Bool
    let actions: DeviceActions

    /// Grouped, with icons; entries that cannot be used for this device are left out instead of greyed.
    var body: some View {
        Button { actions.connect(id) } label: {
            MenuLabel(status == nil ? "连接" : "切换到会话窗口", status == nil ? "play.fill" : "macwindow")
        }
        .disabled(status?.canCancelBeforeSession == true)
        if let status {
            Button { actions.disconnect(id) } label: {
                MenuLabel(status.canCancelBeforeSession ? "取消连接" : "断开连接", "xmark.circle")
            }
        }
        if let notice = actions.powerQualityReconnectNotice(id) {
            Button { actions.reconnectForPowerQuality(id) } label: { MenuLabel(notice, "bolt.badge.clock") }
        }
        if actions.canWake(id) {
            Button { actions.wake(id) } label: { MenuLabel("唤醒", "power") }
        }
        Divider()
        RemoteAppMenu(id: id, actions: actions)
        MacAppMenu(id: id, isConfigured: canBrowseFiles, actions: actions)
        if canBrowseFiles {
            Button { actions.browseFiles(id) } label: { MenuLabel("浏览文件（SFTP）…", "folder") }
        }
        if let alias = actions.sshAlias(id) {
            Button { actions.openTerminal(alias) } label: { MenuLabel("打开终端（\(alias)）", "terminal") }
        }
        RemoteDeviceMenu(id: id, isConfigured: canBrowseFiles, actions: actions.remote)
        Menu {
            Button { actions.performanceMonitor(id) } label: { MenuLabel("性能监视器", "waveform.path.ecg") }
            Button { actions.history(id) } label: { MenuLabel("连接历史", "clock.arrow.circlepath") }
            Button { actions.diagnose(id) } label: { MenuLabel("诊断连接…", "stethoscope") }
            Button { actions.exportDiagnostics(id) } label: { MenuLabel("导出诊断包…", "shippingbox") }
        } label: {
            MenuLabel("性能与诊断", "chart.xyaxis.line")
        }
        Divider()
        Button { actions.edit(id) } label: { MenuLabel("编辑…", "pencil") }
        Button { actions.duplicate(id) } label: { MenuLabel("复制", "plus.square.on.square") }
        Button { actions.exportRDP(id) } label: { MenuLabel("导出为 .rdp 文件…", "square.and.arrow.up") }
        Divider()
        Button(role: .destructive) { actions.delete(id) } label: { MenuLabel("删除…", "trash") }
            .disabled(status != nil)
    }
}

/// A menu item with its SF Symbol; macOS menus drop a Label icon unless asked for both.
struct MenuLabel: View {
    let title: String
    let symbol: String

    init(_ title: String, _ symbol: String) {
        self.title = title
        self.symbol = symbol
    }

    var body: some View {
        Label(title, systemImage: symbol).labelStyle(.titleAndIcon)
    }
}

// MARK: - Card

struct DeviceCard: View {
    let profile: ConnectionProfile
    let status: SessionStatus?
    var activeRoute: Route?
    var launchProfile: ConnectionProfile?
    var reachability: DeviceReachability?
    var transferSummary: String?
    var progress: ConnectionProgress?
    var connectedSince: Date?
    var liveRates: LiveRates?
    var wakeNotice: String?
    let isSelected: Bool
    let actions: DeviceActions

    @Environment(\.openWindow) private var openWindow
    @Environment(HostMonitorModel.self) private var monitor: HostMonitorModel?
    @State private var isHovering = false
    @State private var isDropTargeted = false
    @State private var showsRemoteApps = false

    /// The linked SSH host's load when it is on the monitor page.
    private var hostLoad: String? {
        guard let monitor, let host = monitor.tool.host(for: profile), monitor.isMonitored(host.alias) else { return nil }
        return monitor.summary(host.alias)
    }

    private var gridPrograms: [RemoteApp]? {
        guard BetaFeatures.remotePrograms else { return nil }
        if profile.remoteSystem == .windows || (profile.remoteSystem == nil && !profile.remoteApps.isEmpty) {
            return profile.remoteApps
        }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                MachineAvatar(device: profile)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(profile.name)
                            .font(SoleilTheme.cardTitle)
                            .lineLimit(1)
                        if actions.sshAlias(profile.id) != nil { CapabilityTag(title: "SSH", symbol: "terminal") }
                    }
                    // Room for 编辑 and ⋯, which appear on hover, so the name never moves.
                    .padding(.trailing, SoleilTheme.cardHoverControlsWidth)
                    HStack(spacing: 4) {
                        if let routeTag { RouteTag(text: routeTag) }
                        Text(addressText)
                            .font(SoleilTheme.address)
                            .truncationMode(.middle)
                    }
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .help(routeDescription)
                }
            }

            HStack(spacing: 6) {
                if !profile.username.isEmpty {
                    Text(profile.username).truncationMode(.middle).layoutPriority(-1)
                }
                if let reachability, reachability.state != .connected {
                    if !profile.username.isEmpty { Text("·") }
                    DeviceReachabilityLabel(reachability: reachability)
                }
            }
            .font(SoleilTheme.cardDetail)
            .foregroundStyle(SoleilTheme.secondaryText)
            .lineLimit(1)
            .frame(height: 15)

            // State on the left, the resident action on the right; the state text gives way when
            // the buttons need the room.
            HStack(spacing: 6) {
                statusLine
                    .font(SoleilTheme.cardDetail)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(-1)
                Spacer(minLength: 6)
                cardButtons
            }
            .frame(height: 24)
        }
        .modifier(MachineCardChrome(isHovering: isHovering, isSelected: isSelected, isTargeted: isDropTargeted))
        // One button-like element whose default action (AXPress / VoiceOver) connects;
        // the buttons and the "…" menu's items are exposed as named actions.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(status == nil ? "连接到这台设备" : "切换到会话窗口")
        .accessibilityAction { actions.connect(profile.id) }
        .accessibilityActions {
            if gridPrograms != nil {
                Button("程序") { showsRemoteApps = true }
            }
            if profile.tunnel.isConfigured {
                Button("浏览文件") { actions.browseFiles(profile.id) }
            }
            if actions.canWake(profile.id) {
                Button("唤醒") { actions.wake(profile.id) }
            }
            Button("编辑") { actions.edit(profile.id) }
            Button("复制") { actions.duplicate(profile.id) }
            if let status {
                Button(isConnecting(status) ? "取消连接" : "断开连接") { actions.disconnect(profile.id) }
            } else {
                Button("删除") { actions.delete(profile.id) }
            }
        }
        // The visible buttons are accessibility elements of their own (named after
        // the device), next to the card, so UI automation and VoiceOver can press them.
        .overlay(alignment: .topTrailing) {
            if showHoverControls {
                cornerControls
                    .padding(8)
                    .transition(.opacity)
            }
        }
        // Below the overlay, so the pointer over a button still counts as over the card.
        .dropDestination(for: URL.self) { urls, _ in
            let files = urls.filter(\.isFileURL)
            guard profile.tunnel.isConfigured, !files.isEmpty else { return false }
            actions.uploadFiles(profile.id, files)
            return true
        } isTargeted: { isDropTargeted = $0 && profile.tunnel.isConfigured }
        .contentShape(RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius, style: .continuous))
        .onHover {
            isHovering = $0
            actions.prewarmSSH(profile.id, $0)
        }
        .onDisappear { actions.prewarmSSH(profile.id, false) }
        .animation(SoleilMotion.hover, value: isHovering)
        .animation(SoleilMotion.hover, value: isSelected)
    }

    /// 编辑 and the "…" menu, top right, while the card is hovered or selected.
    private var cornerControls: some View {
        HStack(spacing: 2) {
            Button {
                actions.edit(profile.id)
            } label: {
                Image(systemName: "pencil")
            }
            .buttonStyle(.card(.plain))
            .help("编辑")
            .accessibilityLabel("编辑\(profile.name)")
            Menu {
                DeviceMenuItems(id: profile.id, status: status, canBrowseFiles: profile.tunnel.isConfigured,
                                actions: actions)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .frame(width: SoleilTheme.cardCornerButtonSize.width, height: SoleilTheme.cardCornerButtonSize.height)
                    .contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.card(.plain))
            .menuIndicator(.hidden)
            .fixedSize()
            .help("更多操作")
            .accessibilityLabel("\(profile.name)的更多操作")
        }
    }

    private var gridCardPhase: RemoteAppGridSelection.CardPhase {
        guard let status else { return .idle }
        return isConnecting(status) ? .connecting : .connected
    }

    private var showHoverControls: Bool { isHovering || isSelected || showsRemoteApps }

    /// The resident action at the far right (连接, 取消, 切换 and 断开); 程序, 文件 and 终端 fade in
    /// beside it on hover. The program button keeps its place in the hierarchy as a launch starts.
    private var cardButtons: some View {
        HStack(spacing: 4) {
            if gridPrograms != nil && RemoteAppGridSelection.showsLauncher(
                phase: gridCardPhase, cardControlsVisible: showHoverControls, isPresented: showsRemoteApps) {
                programsButton
                    .buttonStyle(.card())
            }
            if gridCardPhase == .idle, showHoverControls, profile.tunnel.isConfigured {
                Button {
                    actions.browseFiles(profile.id)
                } label: {
                    Image(systemName: "folder")
                }
                .buttonStyle(.card())
                .help("浏览文件")
                .accessibilityLabel("浏览\(profile.name)的文件")
                .transition(.opacity)
            }
            if showHoverControls, let alias = actions.sshAlias(profile.id) {
                Button {
                    actions.openTerminal(alias)
                } label: {
                    Image(systemName: "terminal")
                }
                .buttonStyle(.card())
                .help("打开终端（\(alias)）")
                .accessibilityLabel("打开\(profile.name)的终端")
                .transition(.opacity)
            }
            switch gridCardPhase {
            case .connecting:
                Button("取消") { actions.disconnect(profile.id) }
                    .buttonStyle(.card())
                    .help("取消这次连接")
                    .accessibilityLabel("取消连接\(profile.name)")
            case .connected:
                Button("切换") { actions.connect(profile.id) }
                    .buttonStyle(.card(.primary, emphasized: showHoverControls))
                    .help("切换到会话窗口")
                    .accessibilityLabel("切换到\(profile.name)的会话窗口")
                Button {
                    actions.disconnect(profile.id)
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.card())
                .help("断开连接")
                .accessibilityLabel("断开\(profile.name)")
            case .idle:
                Button("连接") { actions.connect(profile.id) }
                    .buttonStyle(.card(.primary, emphasized: showHoverControls))
                    .accessibilityLabel("连接\(profile.name)")
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    @ViewBuilder
    private var programsButton: some View {
        if let programs = gridPrograms {
            Button("程序") { showsRemoteApps.toggle() }
                .accessibilityLabel("\(profile.name)的远程程序")
                .popover(isPresented: $showsRemoteApps, arrowEdge: .bottom) {
                    RemoteAppGrid(programs: programs,
                                  running: actions.runningRemoteAppIDs(profile.id, programs),
                                  openInWindow: { openWindow(id: AppDelegate.remoteAppGridWindowID, value: profile.id) },
                                  open: { actions.openOrActivateRemoteApp(profile.id, $0) },
                                  openAnother: { actions.openRemoteApp(profile.id, $0) },
                                  remove: { actions.removeRemoteApp(profile.id, $0) },
                                  scan: { actions.scanRemoteApps(profile.id) },
                                  manage: { actions.manageRemoteApps(profile.id) },
                                  close: { showsRemoteApps = false })
                }
        }
    }

    /// Not connected yet (an engine reconnect keeps 切换 and 断开).
    private func isConnecting(_ status: SessionStatus) -> Bool { !status.hasConnected }

    /// Y2/Y3: the third line follows the state; picture settings moved to its tooltip.
    @ViewBuilder
    private var statusLine: some View {
        if isDropTargeted {
            Label("松开上传到远程的“下载”文件夹", systemImage: "square.and.arrow.up")
                .foregroundStyle(SoleilTheme.accent)
        } else if let progress {
            ConnectionStepsLine(progress: progress)
        } else if let status, status.isEstablished {
            ConnectedLine(status: status, since: connectedSince, rates: liveRates,
                          usesPowerQuality: actions.usesPowerQuality(profile.id))
        } else if let status {
            StatusBadge(status: status, routeName: activeRoute?.name,
                        usesPowerQuality: actions.usesPowerQuality(profile.id))
        } else if let wakeNotice {
            Text(wakeNotice).foregroundStyle(SoleilTheme.accent).help(wakeNotice)
        } else if let transferSummary {
            Label(transferSummary, systemImage: "arrow.up.arrow.down")
                .foregroundStyle(SoleilTheme.accent)
        } else if let hostLoad {
            Label(hostLoad, systemImage: "gauge.with.dots.needle.33percent")
                .help(pictureSummary)
        } else {
            LastConnectedLine(date: profile.lastConnectedAt)
                .help(pictureSummary)
        }
    }

    private var pictureSummary: String {
        var parts = [profile.resolution.summary]
        if profile.display.pixelDensity == .standard { parts.append(profile.display.pixelDensity.title) }
        parts.append(profile.display.codec.title)
        return parts.joined(separator: " · ")
    }

    private var routeDescription: String {
        DeviceAddress.effective(profile, launch: launchProfile).routeDescription
    }

    /// The route's name when the device has routes, else "SSH" for a tunnel.
    private var routeTag: String? {
        DeviceAddress.routeTag(profile, activeRoute: activeRoute, launch: launchProfile)
    }

    /// The address without the SSH user: "ssh-host → rdp-host:port" for a tunnel.
    private var addressText: String { DeviceAddress.text(profile, launch: launchProfile) }

    private var accessibilityText: String {
        var parts = [profile.name, routeDescription, "用户 \(profile.username)"]
        if let activeRoute { parts.append("经 \(activeRoute.name)") }
        if let progress { parts.append(progress.title) }
        else if let status { parts.append(status.title) }
        else if let wakeNotice { parts.append(wakeNotice) }
        if let reachability, reachability.state != .connected { parts.append(reachability.title) }
        return parts.joined(separator: "，")
    }
}

struct StatusBadge: View {
    let status: SessionStatus
    var routeName: String?
    var usesPowerQuality = false

    var body: some View {
        HStack(spacing: 5) {
            if status.isEstablished {
                Circle().fill(SoleilTheme.statusColor(status)).frame(width: 7, height: 7)
            } else {
                ProgressView().controlSize(.mini)
            }
            Group {
                if case let .waking(until) = status {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        let remaining = max(0, Int(ceil(until.timeIntervalSince(context.date))))
                        Text("正在唤醒…（剩余 \(remaining) 秒）")
                    }
                } else {
                    Text(status.title)
                }
            }
            .foregroundStyle(SoleilTheme.statusColor(status))
            if usesPowerQuality, status.isEstablished {
                Text("省电画质").foregroundStyle(SoleilTheme.secondaryText)
            }
        }
    }
}

#if DEBUG
#Preview("网格") {
    DeviceCollectionView(profiles: PreviewData.profiles, layout: .grid, selection: .constant([]),
                         status: { $0 == PreviewData.profiles[0].id ? .connected : nil },
                         actions: PreviewData.noActions)
        .frame(width: 800, height: 420)
}

#Preview("列表") {
    DeviceCollectionView(profiles: PreviewData.profiles + [PreviewData.routedProfile], layout: .list,
                         selection: .constant([]),
                         status: { $0 == PreviewData.profiles[1].id ? .connecting : nil },
                         actions: PreviewData.noActions)
        .frame(width: 700, height: 320)
}

/// The table beside the sidebar at the main window's minimum width: every column fits.
#Preview("列表（最窄）") {
    DeviceCollectionView(profiles: PreviewData.profiles + [PreviewData.routedProfile], layout: .list,
                         selection: .constant([]), status: { _ in nil }, actions: PreviewData.noActions)
        .frame(width: 500, height: 260)
}
#endif
