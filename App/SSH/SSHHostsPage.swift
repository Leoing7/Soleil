import AppKit
import SoleilCore
import SwiftUI

/// How SSH hosts are ordered inside their group.
enum SSHHostSort: String, CaseIterable {
    case name, address

    var title: String {
        switch self {
        case .name: return "名称"
        case .address: return "地址"
        }
    }
}

/// SSH 主机: the hosts of `~/.ssh/config` as cards or a list, grouped; the chosen one in the inspector.
struct SSHHostsPage: View {
    let model: SSHToolModel
    let actions: SSHToolActions
    @AppStorage("sshHostLayout") private var layout: DeviceLayout = .list
    @AppStorage("sshHostSort") private var sort: SSHHostSort = .name
    @AppStorage("sshHostInspector") private var showsInspector = false
    @State private var search = ""
    @State private var selection: String?
    /// The grid's width, for how many cards fit in a row (arrow keys).
    @State private var gridWidth: CGFloat = 0
    @State private var editor: SSHHostEditorRequest?
    @State private var pendingDeletion: String?
    @State private var keySetup: SSHKeySheetRequest?
    @FocusState private var searchFocused: Bool

    private var grouped: [(group: String, records: [SSHHostRecord])] {
        let matches = model.records(matching: search)
        let groups = Dictionary(grouping: matches) { model.meta($0.alias).group }
        return groups.keys.sorted { lhs, rhs in
            if lhs.isEmpty != rhs.isEmpty { return rhs.isEmpty }
            return lhs.localizedStandardCompare(rhs) == .orderedAscending
        }.map { ($0, sorted(groups[$0] ?? [])) }
    }

    private func sorted(_ records: [SSHHostRecord]) -> [SSHHostRecord] {
        records.sorted { lhs, rhs in
            switch sort {
            case .name: return lhs.alias.localizedStandardCompare(rhs.alias) == .orderedAscending
            case .address: return lhs.resolvedHost.localizedStandardCompare(rhs.resolvedHost) == .orderedAscending
            }
        }
    }

    private func groupTitle(_ group: String) -> String {
        group.isEmpty ? (model.groups.isEmpty ? "全部" : "未分组") : group
    }

    private var visibleCount: Int { grouped.reduce(0) { $0 + $1.records.count } }

    @State private var listPage = 0

    private var paging: Paging {
        Paging(total: visibleCount, size: layout == .grid ? Paging.gridSize : Paging.listSize, requested: listPage)
    }

    /// The hosts on the current page, in the same groups and order as the whole list.
    private var shownGroups: [(group: String, records: [SSHHostRecord])] {
        paging.groups(grouped, count: { $0.records.count }, cut: { ($0.group, Array($0.records[$1])) })
    }

    var body: some View {
        page
            .inspector(isPresented: $showsInspector) {
                inspector
                    .inspectorColumnWidth(min: 290, ideal: 330, max: 460)
            }
            .navigationTitle(MainPage.sshHosts.title)
            .focusedSceneValue(\.pageSearchFocus, PageSearchFocus(title: "查找主机") { searchFocused = true })
            .onChange(of: search) {
                // A host hidden by the search is no longer chosen (⌫, ↩ and the inspector act on it).
                if let selection, !grouped.contains(where: { $0.records.contains { $0.alias == selection } }) {
                    self.selection = nil
                }
            }
            .toolbar { toolbar }
            .sheet(item: $editor) { request in
                SSHHostEditorSheet(model: model, request: request) { alias in selection = alias }
            }
            .sheet(item: $keySetup) { request in
                SSHHostKeySheet(model: model, alias: request.alias)
            }
            .confirmationDialog("删除主机“\(pendingDeletion ?? "")”？", isPresented: Binding(
                get: { pendingDeletion != nil }, set: { if !$0 { pendingDeletion = nil } }), titleVisibility: .visible) {
                Button("删除", role: .destructive) {
                    if let alias = pendingDeletion { model.delete(alias) }
                    pendingDeletion = nil
                }
            } message: {
                Text("会从 ~/.ssh/config 删掉它的 Host 段，删除前先备份原文件。")
            }
            .alert("SSH 主机", isPresented: Binding(get: { model.alert != nil }, set: { if !$0 { model.alert = nil } })) {
                Button("好") { model.alert = nil }
            } message: {
                Text(model.alert ?? "")
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                model.reload()
            }
    }

    private var page: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.sshHosts.title, count: "\(visibleCount) 台") {
                Button { editor = .new } label: { Label("新建主机", systemImage: "plus") }
                    .buttonStyle(.headerPrimary)
                    .help("新建 SSH 主机")
                PageSearchField(text: $search, prompt: "搜索名称、地址、分组", isFocused: $searchFocused)
            }
            content
                .frame(maxHeight: .infinity)
        }
    }

    @ViewBuilder
    private var content: some View {
        if model.records.isEmpty {
            ContentUnavailableView {
                Label(model.loadError == nil ? "还没有 SSH 主机" : "读不了 ~/.ssh/config", systemImage: "server.rack")
            } description: {
                Text(model.loadError ?? "主机保存在 ~/.ssh/config")
            } actions: {
                Button("新建主机…") { editor = .new }
            }
        } else if visibleCount == 0 {
            ContentUnavailableView.search(text: search)
        } else {
            VStack(spacing: 0) {
                ZStack {
                    switch layout {
                    case .grid: grid.transition(.opacity)
                    case .list: list.transition(.opacity)
                    }
                }
                .animation(SoleilMotion.layout, value: layout)
                PageBar(page: $listPage, paging: paging)
            }
            .onChange(of: search) { listPage = 0 }
        }
    }

    // MARK: Grid

    private var grid: some View {
        ScrollViewReader { proxy in
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                Color.clear.frame(height: 0).id(Self.pageTop)
                ForEach(shownGroups, id: \.group) { group in
                    VStack(alignment: .leading, spacing: 10) {
                        if grouped.count > 1 || !group.group.isEmpty {
                            Text(groupTitle(group.group))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(SoleilTheme.secondaryText)
                        }
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: SoleilTheme.cardMinWidth),
                                                     spacing: SoleilTheme.cardSpacing)],
                                  spacing: SoleilTheme.cardSpacing) {
                            ForEach(Array(group.records.enumerated()), id: \.element.id) { index, record in
                                SSHHostCard(model: model, record: record, isSelected: selection == record.alias,
                                            actions: actions, edit: { editor = .edit(record.alias) },
                                            menu: { menu(record) })
                                    .modifier(StaggeredEntrance(page: "ssh-hosts", index: index))
                                    .id(record.alias)
                                    .onTapGesture(count: 2) { actions.openTerminal(record.alias) }
                                    .simultaneousGesture(TapGesture().onEnded { selection = record.alias })
                                    .contextMenu { menu(record) }
                            }
                        }
                    }
                }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { gridWidth = $0 }
            .padding(SoleilTheme.gridPadding)
        }
        .contentShape(Rectangle())
        .onTapGesture { selection = nil }
        .onChange(of: paging.page) { showPage(proxy) }
        .focusable()
        .focusEffectDisabled()
        .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow]) { press in
            moveInGrid(press.key, proxy)
        }
        .onKeyPress(.space) { toggleInspector() }
        .onKeyPress(.return) {
            guard let selection else { return .ignored }
            actions.openTerminal(selection)
            return .handled
        }
        .onDeleteCommand { askDelete() }
        }
    }

    private static let pageTop = "page-top"

    /// After the page changed (the view stays, so it keeps the keyboard focus): the selected host
    /// when it is on this page (arrow keys across pages), else the top of the page.
    private func showPage(_ proxy: ScrollViewProxy) {
        if let selection, shownGroups.contains(where: { $0.records.contains { $0.alias == selection } }) {
            proxy.scrollTo(selection)
        } else {
            proxy.scrollTo(Self.pageTop, anchor: .top)
        }
    }

    /// Arrow keys in the grid: ← → through the hosts in order, ↑ ↓ to the same column a row away
    /// (each group starts a new row).
    private func moveInGrid(_ key: KeyEquivalent, _ proxy: ScrollViewProxy) -> KeyPress.Result {
        guard let direction = GridNavigation.Direction(key) else { return .ignored }
        let columns = GridNavigation.columns(width: gridWidth, minimum: SoleilTheme.cardMinWidth,
                                             spacing: SoleilTheme.cardSpacing)
        guard let next = GridNavigation.target(from: selection, sections: shownGroups.map { $0.records.map(\.alias) },
                                               columns: columns, direction: direction) else { return .ignored }
        selection = next
        withAnimation(SoleilMotion.spring) { proxy.scrollTo(next) }
        return .handled
    }

    // MARK: List

    private var list: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: SoleilTheme.rowCardSpacing) {
                    Color.clear.frame(height: 0).id(Self.pageTop)
                    if let error = model.loadError {
                        Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(SoleilTheme.warning)
                    }
                    ForEach(shownGroups, id: \.group) { group in
                        if grouped.count > 1 || !group.group.isEmpty {
                            Text(groupTitle(group.group))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(SoleilTheme.secondaryText)
                                .padding(.top, group.group == shownGroups.first?.group ? 0 : 10)
                        }
                        ForEach(group.records) { record in
                            SSHHostRow(model: model, record: record, isSelected: selection == record.alias,
                                       actions: actions, edit: { editor = .edit(record.alias) },
                                       menu: { menu(record) })
                                .id(record.alias)
                                .onTapGesture(count: 2) { actions.openTerminal(record.alias) }
                                .simultaneousGesture(TapGesture().onEnded { selection = record.alias })
                                .contextMenu { menu(record) }
                        }
                    }
                }
                .padding(SoleilTheme.gridPadding)
            }
            .contentShape(Rectangle())
            .onTapGesture { selection = nil }
            .onChange(of: paging.page) { showPage(proxy) }
            .focusable()
            .focusEffectDisabled()
            .onKeyPress(.upArrow) { moveSelection(-1, proxy) }
            .onKeyPress(.downArrow) { moveSelection(1, proxy) }
            .onKeyPress(.space) { toggleInspector() }
            .onKeyPress(.return) {
                guard let selection else { return .ignored }
                actions.openTerminal(selection)
                return .handled
            }
            .onDeleteCommand { askDelete() }
        }
    }

    /// ↑ and ↓ in the list: the previous or next host across groups.
    private func moveSelection(_ step: Int, _ proxy: ScrollViewProxy) -> KeyPress.Result {
        let aliases = grouped.flatMap(\.records).map(\.alias)
        guard !aliases.isEmpty else { return .ignored }
        let next: Int
        if let selection, let index = aliases.firstIndex(of: selection) {
            next = min(max(index + step, 0), aliases.count - 1)
        } else {
            next = step > 0 ? 0 : aliases.count - 1
        }
        selection = aliases[next]
        let target = paging.page(containing: next)
        if target != paging.page {
            listPage = target
        } else {
            proxy.scrollTo(aliases[next])
        }
        return .handled
    }

    private func toggleInspector() -> KeyPress.Result {
        guard selection != nil || showsInspector else { return .ignored }
        withAnimation(SoleilMotion.spring) { showsInspector.toggle() }
        return .handled
    }

    private func askDelete() {
        if let selection, model.record(selection)?.isEditable == true { pendingDeletion = selection }
    }

    @ViewBuilder
    private func menu(_ record: SSHHostRecord) -> some View {
        Button { actions.openTerminal(record.alias) } label: { MenuLabel("打开终端", "terminal") }
        Button { actions.openFiles(record.alias) } label: { MenuLabel("打开文件", "folder") }
        if let device = model.linkedDevice(for: record) {
            Button { actions.connectDevice(device.id) } label: { MenuLabel("连接远程桌面“\(device.name)”", "display") }
        }
        Divider()
        Button {
            selection = record.alias
            withAnimation(SoleilMotion.spring) { showsInspector = true }
        } label: { MenuLabel("显示简介", "info.circle") }
        Button { editor = .edit(record.alias) } label: { MenuLabel("编辑…", "pencil") }
        Button { editor = .duplicate(record.alias) } label: { MenuLabel("复制…", "plus.square.on.square") }
        Button { keySetup = SSHKeySheetRequest(alias: record.alias) } label: { MenuLabel("配置免密登录…", "key") }
        Divider()
        Button(role: .destructive) { pendingDeletion = record.alias } label: { MenuLabel("删除…", "trash") }
            .disabled(!record.isEditable)
    }

    // MARK: Inspector

    @ViewBuilder
    private var inspector: some View {
        if let selection, let record = model.record(selection) {
            SSHHostDetailView(model: model, record: record, actions: actions, edit: { editor = .edit(selection) })
                .id(selection)
        } else {
            ContentUnavailableView("选择一台主机", systemImage: "server.rack")
        }
    }

    // MARK: Toolbar

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .automatic) {
            Picker("布局", selection: $layout) {
                Label("网格", systemImage: "square.grid.2x2").tag(DeviceLayout.grid)
                Label("列表", systemImage: "list.bullet").tag(DeviceLayout.list)
            }
            .pickerStyle(.segmented)
            .help("切换网格或列表")
        }
        ToolbarItem(placement: .automatic) {
            Menu {
                Picker("排序", selection: $sort) {
                    ForEach(SSHHostSort.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.inline)
            } label: {
                Label("排序", systemImage: "arrow.up.arrow.down")
            }
            .help("排序：\(sort.title)")
        }
        ToolbarItem(placement: .primaryAction) {
            Button {
                withAnimation(SoleilMotion.spring) { showsInspector.toggle() }
            } label: {
                Label("简介", systemImage: "sidebar.trailing")
            }
            .keyboardShortcut("i", modifiers: [.command, .option])
            .help("显示或隐藏简介（⌥⌘I）")
        }
    }
}

// MARK: - Card

struct SSHHostCard<Menu: View>: View {
    let model: SSHToolModel
    let record: SSHHostRecord
    let isSelected: Bool
    let actions: SSHToolActions
    let edit: () -> Void
    @ViewBuilder let menu: () -> Menu
    @State private var isHovering = false

    private var connection: SSHHostConnection? { model.existingConnection(record.alias) }
    private var device: ConnectionProfile? { model.linkedDevice(for: record) }
    private var meta: SSHHostMeta { model.meta(record.alias) }
    private var showsHoverControls: Bool { isHovering || isSelected }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                MachineAvatar(host: record.alias, color: meta.avatarColor)
                VStack(alignment: .leading, spacing: 2) {
                    SSHHostTitle(record: record, hasDesktop: device != nil, sharedWithAgent: meta.agentShare)
                        // Room for 编辑 and ⋯, which appear on hover, so the name never moves.
                        .padding(.trailing, SoleilTheme.cardHoverControlsWidth)
                    SSHHostAddress(record: record)
                }
            }
            HStack(spacing: 6) {
                SSHHostStateLine(model: model, alias: record.alias, showsIdle: true)
                    .layoutPriority(-1)
                Spacer(minLength: 4)
                SSHHostButtons(record: record, device: device, actions: actions, isEmphasized: showsHoverControls,
                               showsDesktop: showsHoverControls)
            }
            .font(SoleilTheme.cardDetail)
            .lineLimit(1)
            .frame(height: 24)
        }
        .modifier(MachineCardChrome(isHovering: isHovering, isSelected: isSelected))
        .overlay(alignment: .topTrailing) {
            if showsHoverControls {
                SSHHostCornerControls(alias: record.alias, edit: edit, menu: menu)
                    .padding(8)
                    .transition(.opacity)
            }
        }
        .onHover { isHovering = $0 }
        .animation(SoleilMotion.hover, value: isHovering)
        .animation(SoleilMotion.hover, value: isSelected)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(record.alias)，\(record.summary)")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { actions.openTerminal(record.alias) }
    }
}

/// The alias with its tags: 桌面 for a linked remote desktop, a magenta mark when shared with Agents.
struct SSHHostTitle: View {
    let record: SSHHostRecord
    let hasDesktop: Bool
    let sharedWithAgent: Bool

    var body: some View {
        HStack(spacing: 6) {
            Text(record.alias).font(SoleilTheme.cardTitle).lineLimit(1).layoutPriority(1)
            if hasDesktop { CapabilityTag(title: "桌面", symbol: "display") }
            if sharedWithAgent {
                Image(systemName: "sparkles")
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.aiControlColor)
                    .help("已分享给 Agent")
            }
        }
    }
}

/// `user@host:port`, behind the jump host when there is one.
struct SSHHostAddress: View {
    let record: SSHHostRecord

    var body: some View {
        HStack(spacing: 4) {
            if !record.resolvedJump.isEmpty {
                // Unlike `RouteTag`, it may shorten: jump host names can be long.
                Text("经 \(record.resolvedJump)")
                    .font(.caption2.weight(.semibold))
                    .truncationMode(.middle)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .overlay(Capsule().strokeBorder(SoleilTheme.secondaryText.opacity(0.6), lineWidth: 1))
                    .help("经跳板机 \(record.resolvedJump)")
                    .layoutPriority(1)
            }
            Text(record.summary)
                .font(SoleilTheme.address)
                .truncationMode(.middle)
        }
        .foregroundStyle(SoleilTheme.secondaryText)
        .lineLimit(1)
    }
}

/// The login state; while idle, the monitor's load line if the host is watched.
struct SSHHostStateLine: View {
    let model: SSHToolModel
    let alias: String
    /// Show 未登录 for an idle host (cards); list rows show nothing then.
    var showsIdle = true
    /// Beside the alias in a list row: 已登录 becomes the dot alone when the row is narrow.
    var isCompact = false

    var body: some View {
        let connection = model.existingConnection(alias)
        switch connection?.state ?? .idle {
        case .ready:
            // A login that has just finished draws its check once, then settles into the dot.
            let intro = connection?.readySince.map { Date().timeIntervalSince($0) < 1.5 } ?? false
            if isCompact {
                ViewThatFits(in: .horizontal) {
                    loggedIn(intro).fixedSize()
                    ConnectedMark(playsIntro: intro)
                        .help("已登录")
                        .accessibilityLabel("已登录")
                }
            } else {
                loggedIn(intro)
            }
        case .connecting:
            HStack(spacing: 5) { HandshakeDots(); Text("正在登录") }
                .foregroundStyle(SoleilTheme.secondaryText)
        case .needsPassword:
            Text("等待密码").foregroundStyle(SoleilTheme.warning)
        case .failed(let title, let detail):
            Text(title).foregroundStyle(SoleilTheme.danger).help(detail)
        case .idle:
            if let load = MonitorSummary.text(model: model, alias: alias) {
                Label(load, systemImage: "gauge.with.dots.needle.33percent").foregroundStyle(SoleilTheme.secondaryText)
            } else if showsIdle {
                Text("未登录").foregroundStyle(SoleilTheme.secondaryText)
            }
        }
    }

    private func loggedIn(_ intro: Bool) -> some View {
        HStack(spacing: 5) {
            ConnectedMark(playsIntro: intro)
            Text("已登录")
        }
        .foregroundStyle(SoleilTheme.reachabilityOnline)
    }
}

/// 文件 and 终端 always; 桌面 for a linked remote desktop. 终端 turns solid on hover or selection.
struct SSHHostButtons: View {
    let record: SSHHostRecord
    let device: ConnectionProfile?
    let actions: SSHToolActions
    let isEmphasized: Bool
    var showsDesktop = true

    var body: some View {
        HStack(spacing: 4) {
            if showsDesktop, let device {
                Button { actions.connectDevice(device.id) } label: { Image(systemName: "display") }
                    .buttonStyle(.card())
                    .help("连接远程桌面“\(device.name)”")
                    .accessibilityLabel("连接\(record.alias)的远程桌面")
                    .transition(.opacity)
            }
            Button { actions.openFiles(record.alias) } label: { Image(systemName: "folder") }
                .buttonStyle(.card())
                .help("文件")
                .accessibilityLabel("打开\(record.alias)的文件")
            Button { actions.openTerminal(record.alias) } label: { Label("终端", systemImage: "terminal") }
                .labelStyle(.titleAndIcon)
                .buttonStyle(.card(.primary, emphasized: isEmphasized))
                .accessibilityLabel("打开\(record.alias)的终端")
        }
        .fixedSize()
    }
}

/// 编辑 and the "…" menu, shown while the host is hovered or selected.
struct SSHHostCornerControls<Menu: View>: View {
    let alias: String
    let edit: () -> Void
    @ViewBuilder let menu: () -> Menu

    var body: some View {
        HStack(spacing: 2) {
            Button(action: edit) { Image(systemName: "pencil") }
                .buttonStyle(.card(.plain))
                .help("编辑")
                .accessibilityLabel("编辑\(alias)")
            MoreMenuButton(name: alias, menu: menu)
        }
    }
}

/// The bare "…" button of a card or row, opening its menu.
struct MoreMenuButton<Menu: View>: View {
    let name: String
    @ViewBuilder let menu: () -> Menu

    var body: some View {
        SwiftUI.Menu { menu() } label: {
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
        .accessibilityLabel("\(name)的更多操作")
    }
}

/// The monitor page's load line for a host it watches.
@MainActor
enum MonitorSummary {
    static weak var monitor: HostMonitorModel?

    static func text(model: SSHToolModel, alias: String) -> String? {
        guard let monitor, monitor.isMonitored(alias) else { return nil }
        return monitor.summary(alias)
    }
}

struct StatusDotLabelStyle: LabelStyle {
    let color: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7)
            configuration.title.foregroundStyle(color)
        }
    }
}

// MARK: - Row

/// A list row: a card of its own with the badge, the address and the resident 文件 and 终端.
struct SSHHostRow<Menu: View>: View {
    let model: SSHToolModel
    let record: SSHHostRecord
    let isSelected: Bool
    let actions: SSHToolActions
    let edit: () -> Void
    @ViewBuilder let menu: () -> Menu
    @State private var isHovering = false
    @State private var width: CGFloat = 0

    private var connection: SSHHostConnection? { model.existingConnection(record.alias) }
    private var device: ConnectionProfile? { model.linkedDevice(for: record) }
    private var meta: SSHHostMeta { model.meta(record.alias) }
    private var showsHoverControls: Bool { isHovering || isSelected }
    private var isWide: Bool { width >= SoleilTheme.rowCardWideWidth }

    var body: some View {
        HStack(spacing: 12) {
            MachineAvatar(host: record.alias, color: meta.avatarColor, size: SoleilTheme.rowAvatarSize)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    SSHHostTitle(record: record, hasDesktop: device != nil, sharedWithAgent: meta.agentShare)
                    SSHHostStateLine(model: model, alias: record.alias, showsIdle: false,
                                     isCompact: true)
                        .font(.caption)
                        .lineLimit(1)
                }
                SSHHostAddress(record: record)
                    .font(.caption)
            }
            .layoutPriority(-1)
            Spacer(minLength: 8)
            // A wide row keeps a place for 编辑 and ⋯ (shown on hover, so nothing moves) and the
            // 桌面 button; a narrow one leaves them to the context menu so the alias keeps its room.
            if isWide {
                SSHHostCornerControls(alias: record.alias, edit: edit, menu: menu)
                    .opacity(showsHoverControls ? 1 : 0)
                    .allowsHitTesting(showsHoverControls)
                    .accessibilityHidden(!showsHoverControls)
            }
            SSHHostButtons(record: record, device: device, actions: actions, isEmphasized: showsHoverControls,
                           showsDesktop: isWide)
        }
        .padding(.horizontal, 12)
        .frame(height: SoleilTheme.rowCardHeight)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .modifier(MachineCardChrome(isHovering: isHovering, isSelected: isSelected, padding: 0))
        .onHover { isHovering = $0 }
        .animation(SoleilMotion.hover, value: isHovering)
        .animation(SoleilMotion.hover, value: isSelected)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(record.alias)，\(record.summary)")
        .accessibilityAction { actions.openTerminal(record.alias) }
    }
}
