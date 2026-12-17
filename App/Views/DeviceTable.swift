import Foundation
import SoleilCore
import SwiftUI

/// How the grid is ordered (the toolbar's 排序 menu). The table sorts by its column headers.
enum DeviceSort: String, CaseIterable {
    case name, recent, onlineFirst

    var title: String {
        switch self {
        case .name: "名称"
        case .recent: "最近使用"
        case .onlineFirst: "在线优先"
        }
    }

    func sorted(_ profiles: [ConnectionProfile], isOnline: (ConnectionProfile) -> Bool) -> [ConnectionProfile] {
        let byName: (ConnectionProfile, ConnectionProfile) -> Bool = {
            $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        switch self {
        case .name:
            return profiles.sorted(by: byName)
        case .recent:
            return profiles.sorted { a, b in
                switch (a.lastConnectedAt, b.lastConnectedAt) {
                case let (x?, y?) where x != y: x > y
                case (.some, nil): true
                case (nil, .some): false
                default: byName(a, b)
                }
            }
        case .onlineFirst:
            let online = Set(profiles.filter(isOnline).map(\.id))
            return profiles.sorted { a, b in
                let (x, y) = (online.contains(a.id), online.contains(b.id))
                return x != y ? x : byName(a, b)
            }
        }
    }
}

/// What the card and the table show for a device's route and address.
enum DeviceAddress {
    /// The profile as it connects now: the running route, else the one a connection would pick.
    static func effective(_ profile: ConnectionProfile, launch: ConnectionProfile?) -> ConnectionProfile {
        launch ?? SessionRouteSelection.preview(for: profile)?.actual ?? profile
    }

    /// The route's name when the device has routes, else "SSH" for a tunnel; nil for a direct device.
    static func routeTag(_ profile: ConnectionProfile, activeRoute: Route?, launch: ConnectionProfile?) -> String? {
        if !profile.routes.isEmpty {
            let route = activeRoute ?? SessionRouteSelection.preview(for: profile)?.route
            if let name = route?.name.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        }
        return effective(profile, launch: launch).tunnel.enabled ? "SSH" : nil
    }

    /// Without the SSH user: "ssh-host → rdp-host:port" for a tunnel.
    static func text(_ profile: ConnectionProfile, launch: ConnectionProfile?) -> String {
        let target = effective(profile, launch: launch)
        guard target.tunnel.enabled else { return target.endpoint }
        let ssh = target.tunnel.host.trimmingCharacters(in: .whitespaces) + (target.tunnel.port.map { ":\($0)" } ?? "")
        return "\(ssh) → \(target.endpoint)"
    }
}

/// One row of the device table; the sort keys put missing values last.
struct DeviceTableRow: Identifiable {
    let profile: ConnectionProfile
    let status: SessionStatus?
    let reachability: DeviceReachability?
    let progress: ConnectionProgress?
    let connectedSince: Date?
    let rates: LiveRates?
    let wakeNotice: String?
    let address: String
    let route: String
    /// Connected, connecting, online, not checked, offline.
    let stateRank: Int
    /// The RDP server's reply time, or the running session's latency. Never an SSH server's.
    let latency: Int?

    var id: UUID { profile.id }
    var name: String { profile.name }
    var user: String { profile.username }
    var latencyKey: Int { latency ?? .max }
    var lastConnectedKey: Date { profile.lastConnectedAt ?? .distantPast }

    init(profile: ConnectionProfile, status: SessionStatus?, activeRoute: Route?, launch: ConnectionProfile?,
         reachability: DeviceReachability?, progress: ConnectionProgress?, connectedSince: Date?, rates: LiveRates?,
         wakeNotice: String? = nil) {
        self.profile = profile
        self.status = status
        self.reachability = reachability
        self.progress = progress
        self.connectedSince = connectedSince
        self.rates = rates
        self.wakeNotice = wakeNotice
        address = DeviceAddress.text(profile, launch: launch)
        route = DeviceAddress.routeTag(profile, activeRoute: activeRoute, launch: launch) ?? "直连"
        if status?.isEstablished == true {
            stateRank = 0
            latency = rates?.rttMs.map { Int($0.rounded()) }
        } else {
            stateRank = status != nil ? 1 : reachability?.appearsOnline == true ? 2
                : reachability?.latestResult == nil || reachability?.latestResult?.isReachable == true ? 3 : 4
            if case .rdp = reachability?.target { latency = reachability?.latencyMilliseconds } else { latency = nil }
        }
    }
}

/// The list layout. Click a header to sort; right-click the headers to hide columns (not 名称).
/// The sort and the hidden columns are kept in the app settings.
struct DeviceTable<MenuContent: View>: View {
    let rows: [DeviceTableRow]
    @Binding var selection: Set<UUID>
    let actions: DeviceActions
    @ViewBuilder let menu: (Set<UUID>) -> MenuContent
    let open: (Set<UUID>) -> Void

    @AppStorage(AppSettingsKey.deviceTableSort) private var savedSort = Column.name.rawValue + ":asc"
    @AppStorage(AppSettingsKey.deviceTableColumns) private var savedColumns = Data()
    @State private var sortOrder: [KeyPathComparator<DeviceTableRow>] = [Column.name.comparator(.forward)]
    @State private var columns = TableColumnCustomization<DeviceTableRow>()
    @State private var loaded = false

    enum Column: String, CaseIterable {
        case name, address, user, route, state, latency, lastConnected
        /// The 操作 column: not sortable and never hidden.
        static var actions: String { "actions" }

        func comparator(_ order: SortOrder) -> KeyPathComparator<DeviceTableRow> {
            switch self {
            case .name: KeyPathComparator(\DeviceTableRow.name, comparator: .localizedStandard, order: order)
            case .address: KeyPathComparator(\DeviceTableRow.address, comparator: .localizedStandard, order: order)
            case .user: KeyPathComparator(\DeviceTableRow.user, comparator: .localizedStandard, order: order)
            case .route: KeyPathComparator(\DeviceTableRow.route, comparator: .localizedStandard, order: order)
            case .state: KeyPathComparator(\DeviceTableRow.stateRank, order: order)
            case .latency: KeyPathComparator(\DeviceTableRow.latencyKey, order: order)
            case .lastConnected: KeyPathComparator(\DeviceTableRow.lastConnectedKey, order: order)
            }
        }

        init?(_ comparator: KeyPathComparator<DeviceTableRow>) {
            guard let column = Self.allCases.first(where: { $0.comparator(.forward).keyPath == comparator.keyPath })
            else { return nil }
            self = column
        }
    }

    @State private var page = 0

    private var sortedRows: [DeviceTableRow] {
        rows.sorted(using: sortOrder + [Column.name.comparator(.forward)])
    }

    private var paging: Paging { Paging(total: rows.count, size: Paging.listSize, requested: page) }

    var body: some View {
        VStack(spacing: 0) {
            table
            PageBar(page: $page, paging: paging)
        }
        .onChange(of: Set(rows.map(\.id))) {
            // After a search, filter or a device added or removed: the page with the selected
            // row, else the first page.
            let index = sortedRows.firstIndex { selection.contains($0.id) }
            page = index.map(paging.page(containing:)) ?? 0
        }
    }

    private var table: some View {
        // The minimum widths add up so that every column still fits beside the sidebar at the
        // main window's minimum width (720 pt). 名称 keeps the most; 延迟 fits "136 ms".
        Table(Array(sortedRows.page(paging)), selection: $selection, sortOrder: $sortOrder, columnCustomization: $columns) {
            TableColumn("名称", value: \DeviceTableRow.name, comparator: .localizedStandard) { row in
                HStack(spacing: 8) {
                    MachineAvatar(device: row.profile, size: SoleilTheme.tableAvatarSize)
                    Text(row.name).lineLimit(1)
                }
                // The row's height: room around the badge instead of tight striped rows.
                .padding(.vertical, 7)
            }
            .width(min: 96, ideal: 140)
            .customizationID(Column.name.rawValue)
            .disabledCustomizationBehavior(.visibility)

            TableColumn("地址", value: \DeviceTableRow.address, comparator: .localizedStandard) { row in
                Text(row.address).font(SoleilTheme.address).lineLimit(1).truncationMode(.middle)
            }
            .width(min: 56, ideal: 130)
            .customizationID(Column.address.rawValue)

            TableColumn("用户", value: \DeviceTableRow.user, comparator: .localizedStandard) { row in
                Text(row.user).lineLimit(1)
            }
            .width(min: 36, ideal: 80)
            .customizationID(Column.user.rawValue)

            TableColumn("路线", value: \DeviceTableRow.route, comparator: .localizedStandard) { row in
                Text(row.route).lineLimit(1)
            }
            .width(min: 30, ideal: 50)
            .customizationID(Column.route.rawValue)

            TableColumn("状态", value: \DeviceTableRow.stateRank) { row in
                DeviceTableState(row: row, usesPowerQuality: actions.usesPowerQuality(row.id))
            }
            .width(min: 52, ideal: 100)
            .customizationID(Column.state.rawValue)

            TableColumn("延迟", value: \DeviceTableRow.latencyKey) { row in
                Text(row.latency.map { "\($0) ms" + (row.rates?.rttIsPreconnection == true ? "（连接前）" : "") } ?? "—")
                    .monospacedDigit()
                    .foregroundStyle(row.latency == nil ? SoleilTheme.secondaryText : .primary)
            }
            .width(min: 50, ideal: 60)
            .customizationID(Column.latency.rawValue)

            TableColumn("上次连接", value: \DeviceTableRow.lastConnectedKey) { row in
                LastConnectedLine(date: row.profile.lastConnectedAt, labeled: false)
                    .lineLimit(1)
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            .width(min: 56, ideal: 80)
            .customizationID(Column.lastConnected.rawValue)

            TableColumn("操作") { row in
                DeviceTableActions(row: row, actions: actions)
            }
            .width(min: 64, ideal: 104)
            .customizationID(Column.actions)
            .disabledCustomizationBehavior(.visibility)
        }
        .contextMenu(forSelectionType: UUID.self, menu: menu, primaryAction: open)
        .alternatingRowBackgrounds(.disabled)
        .scrollContentBackground(.hidden)
        .modifier(SurfaceContainer())
        .padding(SoleilTheme.gridPadding)
        .onAppear(perform: load)
        .onChange(of: sortOrder) { _, order in
            page = 0
            guard loaded, let first = order.first, let column = Column(first) else { return }
            savedSort = column.rawValue + (first.order == .forward ? ":asc" : ":desc")
        }
        .onChange(of: columns) { _, customization in
            guard loaded, let data = try? JSONEncoder().encode(customization) else { return }
            savedColumns = data
        }
    }

    private func load() {
        let parts = savedSort.split(separator: ":").map(String.init)
        if let column = parts.first.flatMap(Column.init(rawValue:)) {
            sortOrder = [column.comparator(parts.last == "desc" ? .reverse : .forward)]
        }
        if !savedColumns.isEmpty,
           let customization = try? JSONDecoder().decode(TableColumnCustomization<DeviceTableRow>.self, from: savedColumns) {
            columns = customization
        }
        loaded = true
    }
}

/// The row's own buttons: 文件 and 终端 when the device has them, then 连接 (or 取消, 切换 and 断开).
private struct DeviceTableActions: View {
    let row: DeviceTableRow
    let actions: DeviceActions

    var body: some View {
        HStack(spacing: 2) {
            if row.status == nil, row.profile.tunnel.isConfigured {
                Button { actions.browseFiles(row.id) } label: { Image(systemName: "folder") }
                    .buttonStyle(.card(.plain))
                    .help("浏览文件")
                    .accessibilityLabel("浏览\(row.name)的文件")
            }
            if let alias = actions.sshAlias(row.id) {
                Button { actions.openTerminal(alias) } label: { Image(systemName: "terminal") }
                    .buttonStyle(.card(.plain))
                    .help("打开终端（\(alias)）")
                    .accessibilityLabel("打开\(row.name)的终端")
            }
            if let status = row.status {
                if status.hasConnected {
                    Button("切换") { actions.connect(row.id) }
                        .buttonStyle(.card(.primary))
                        .accessibilityLabel("切换到\(row.name)的会话窗口")
                    Button { actions.disconnect(row.id) } label: { Image(systemName: "xmark") }
                        .buttonStyle(.card(.plain))
                        .help("断开连接")
                        .accessibilityLabel("断开\(row.name)")
                } else {
                    Button("取消") { actions.disconnect(row.id) }
                        .buttonStyle(.card())
                        .accessibilityLabel("取消连接\(row.name)")
                }
            } else {
                Button("连接") { actions.connect(row.id) }
                    .buttonStyle(.card(.primary))
                    .accessibilityLabel("连接\(row.name)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// The 状态 cell: the steps while connecting, the connected time, else the reachability.
private struct DeviceTableState: View {
    let row: DeviceTableRow
    let usesPowerQuality: Bool

    var body: some View {
        Group {
            if let progress = row.progress {
                ConnectionStepsLine(progress: progress)
            } else if let status = row.status, status.isEstablished {
                ConnectedLine(status: status, since: row.connectedSince, rates: nil, usesPowerQuality: usesPowerQuality)
            } else if let status = row.status {
                StatusBadge(status: status, usesPowerQuality: usesPowerQuality)
            } else if let wakeNotice = row.wakeNotice {
                Text(wakeNotice).foregroundStyle(SoleilTheme.accent).help(wakeNotice)
            } else if let reachability = row.reachability {
                Text(stateTitle(reachability))
                    .foregroundStyle(reachability.appearsOnline ? SoleilTheme.reachabilityOnline : SoleilTheme.secondaryText)
                    .help(reachability.helpText)
            } else {
                Text("—").foregroundStyle(SoleilTheme.secondaryText)
            }
        }
        .lineLimit(1)
    }

    /// The reachability title without the latency, which has its own column.
    private func stateTitle(_ reachability: DeviceReachability) -> String {
        if reachability.remoteDesktopNotResponding { return "远程桌面没有响应" }
        if case .measured(.reachable, at: _) = reachability.state, case .rdp = reachability.target { return "在线" }
        return reachability.title
    }
}
