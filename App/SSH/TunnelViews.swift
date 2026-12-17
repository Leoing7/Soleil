import AppKit
import SoleilCore
import SwiftUI

/// SSH › 隧道: every forward and proxy with its state, connections and traffic, in the user's
/// groups. A group folds, and starts, stops, renames or deletes its tunnels together.
struct TunnelsPage: View {
    @Bindable var manager: SSHTunnelManager
    @State private var editing: SSHTunnelDefinition?
    @State private var pendingDeletion: SSHTunnelDefinition?
    @State private var selection: UUID?
    @State private var listPage = 0
    /// Folded groups as a JSON list of names ("" = 未分组).
    @AppStorage("tunnelFoldedGroups") private var foldedText = ""
    @State private var renaming: GroupNameRequest?
    @State private var groupAction: GroupAction?

    /// A name typed for a group: renaming one, or a new group for some tunnels.
    struct GroupNameRequest: Identifiable {
        let id = UUID()
        let title: String
        var name: String
        let apply: (String) -> Void
    }

    enum GroupAction: Identifiable {
        case stop(String)
        case delete(String)
        var id: String {
            switch self {
            case .stop(let name): "stop:" + name
            case .delete(let name): "delete:" + name
            }
        }
    }

    /// One page's part of a group; a folded group takes one place and shows no tunnels.
    private struct Section: Identifiable {
        let group: SSHTunnelGroups.Group
        let shown: [SSHTunnelDefinition]
        let folded: Bool
        var id: String { group.name }
    }

    /// Without a named group the list is plain: no 未分组 title, nothing folded away.
    private var hasNamedGroups: Bool { groups.contains { !$0.name.isEmpty } }

    private func isFolded(_ name: String) -> Bool { hasNamedGroups && foldedNames.contains(name) }

    /// Stored as JSON so the unnamed group can be folded too.
    private var foldedNames: Set<String> {
        (try? JSONDecoder().decode(Set<String>.self, from: Data(foldedText.utf8))) ?? []
    }

    private func toggleFold(_ name: String) {
        var names = foldedNames
        if names.contains(name) { names.remove(name) } else { names.insert(name) }
        let existing = Set(groups.map(\.name))
        names.formIntersection(existing)
        foldedText = (try? String(decoding: JSONEncoder().encode(names), as: UTF8.self)) ?? ""
    }

    private var groups: [SSHTunnelGroups.Group] { SSHTunnelGroups.grouped(manager.tunnels) }

    private var paging: Paging {
        Paging(total: groups.reduce(0) { $0 + (isFolded($1.name) ? 1 : $1.tunnels.count) },
               size: Paging.listSize, requested: listPage)
    }

    private var shownGroups: [Section] {
        paging.groups(groups.map { Section(group: $0, shown: $0.tunnels, folded: isFolded($0.name)) },
                      count: { $0.folded ? 1 : $0.group.tunnels.count },
                      cut: { section, range in
                          Section(group: section.group, shown: section.folded ? [] : Array(section.group.tunnels[range]),
                                  folded: section.folded)
                      })
    }

    private var runningCount: Int { manager.tunnels.filter { manager.status($0.id) == .running }.count }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.tunnels.title,
                       count: manager.tunnels.isEmpty ? nil : "\(runningCount) 运行中 · 共 \(manager.tunnels.count) 条") {
                Button { newTunnel(.local) } label: { Label("新建隧道", systemImage: "plus") }
                    .buttonStyle(.headerPrimary)
                    .help("新建隧道")
            }
            if manager.tunnels.isEmpty {
                TunnelsEmptyView(create: newTunnel)
            } else {
                list.id(paging.page)
                PageBar(page: $listPage, paging: paging)
            }
        }
        .navigationTitle(MainPage.tunnels.title)
        .sheet(item: $editing) { tunnel in
            TunnelEditorSheet(manager: manager, tunnel: tunnel, isNew: manager.tunnel(tunnel.id) == nil)
        }
        .confirmationDialog("删除隧道“\(pendingDeletion?.displayName ?? "")”？",
                            isPresented: Binding(get: { pendingDeletion != nil }, set: { if !$0 { pendingDeletion = nil } })) {
            Button("删除", role: .destructive) {
                if let tunnel = pendingDeletion { manager.delete(tunnel.id) }
                pendingDeletion = nil
            }
            Button("取消", role: .cancel) { pendingDeletion = nil }
        }
        .confirmationDialog(groupAction.map(groupDialogTitle) ?? "",
                            isPresented: Binding(get: { groupAction != nil }, set: { if !$0 { groupAction = nil } }),
                            presenting: groupAction) { action in
            switch action {
            case .stop(let name):
                Button("停止本组", role: .destructive) { manager.stopGroup(name) }
            case .delete(let name):
                Button("删除", role: .destructive) { manager.deleteGroup(name) }
            }
            Button("取消", role: .cancel) {}
        }
        .alert(renaming?.title ?? "", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
               presenting: renaming) { request in
            TextField("分组名", text: Binding(get: { renaming?.name ?? "" }, set: { renaming?.name = $0 }))
            Button("好") {
                let name = SSHTunnelGroups.normalized(renaming?.name ?? "")
                if !name.isEmpty { request.apply(name) }
                renaming = nil
            }
            Button("取消", role: .cancel) { renaming = nil }
        }
        .alert("隧道", isPresented: Binding(get: { manager.alert != nil }, set: { if !$0 { manager.alert = nil } })) {
            Button("好") { manager.alert = nil }
        } message: {
            Text(manager.alert ?? "")
        }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                ForEach(shownGroups) { section in
                    VStack(alignment: .leading, spacing: SoleilTheme.rowCardSpacing) {
                        if hasNamedGroups {
                            TunnelGroupHeader(manager: manager, group: section.group, folded: section.folded,
                                              toggleFold: { toggleFold(section.group.name) },
                                              stop: { groupAction = .stop(section.group.name) },
                                              rename: { renameGroup(section.group.name) },
                                              delete: { groupAction = .delete(section.group.name) })
                        }
                        ForEach(Array(section.shown.enumerated()), id: \.element.id) { index, tunnel in
                            TunnelRow(manager: manager, tunnel: tunnel, isSelected: selection == tunnel.id,
                                      edit: { editing = tunnel }, menu: { menu(for: tunnel) })
                                .modifier(StaggeredEntrance(page: "tunnels", index: index))
                                .onTapGesture(count: 2) { editing = tunnel }
                                .simultaneousGesture(TapGesture().onEnded { selection = tunnel.id })
                                .contextMenu { menu(for: tunnel) }
                        }
                    }
                }
            }
            .padding(SoleilTheme.gridPadding)
        }
        .contentShape(Rectangle())
        .onTapGesture { selection = nil }
    }

    private func renameGroup(_ name: String) {
        renaming = GroupNameRequest(title: "重命名分组“\(name)”", name: name) { manager.renameGroup(name, to: $0) }
    }

    private func newGroup(for tunnel: SSHTunnelDefinition) {
        renaming = GroupNameRequest(title: "新分组", name: "") { manager.setGroup([tunnel.id], to: $0) }
    }

    private func groupDialogTitle(_ action: GroupAction) -> String {
        switch action {
        case .stop(let name):
            let live = manager.members(of: name).filter { manager.status($0.id).isActive }
            let connections = live.reduce(0) { $0 + (manager.counters[$1.id]?.active ?? 0) }
            return "停止“\(name.isEmpty ? "未分组" : name)”的 \(live.count) 条隧道？"
                + (connections > 0 ? "\(connections) 个连接会断开。" : "")
        case .delete(let name):
            return "删除分组“\(name)”和其中的 \(manager.members(of: name).count) 条隧道？"
        }
    }

    private func newTunnel(_ kind: SSHTunnelDefinition.Kind) {
        let host = manager.tool.records.first?.alias ?? ""
        editing = SSHTunnelDefinition(host: host, kind: kind, listenPort: Self.defaultPort(kind))
    }

    /// The usual port of a proxy kind; 0 (ask) for forwards.
    static func defaultPort(_ kind: SSHTunnelDefinition.Kind) -> Int {
        switch kind {
        case .socks: 1080
        case .http: 8118
        case .mixed: 7890
        case .reverseProxy: 3128
        case .local, .remote: 0
        }
    }

    @ViewBuilder
    private func menu(for tunnel: SSHTunnelDefinition) -> some View {
        Button(manager.status(tunnel.id).isActive ? "停止" : "启动") { manager.toggle(tunnel.id) }
        Button("编辑…") { editing = tunnel }
        Button("复制一份") {
            var copy = tunnel
            copy.id = UUID()
            copy.name = tunnel.name.isEmpty ? "" : tunnel.name + " 副本"
            copy.autostart = false
            editing = copy
        }
        TunnelCopyCommands(manager: manager, tunnel: tunnel)
        Menu("移到分组") {
            let current = SSHTunnelGroups.normalized(tunnel.group)
            ForEach(SSHTunnelGroups.names(manager.tunnels), id: \.self) { name in
                Button(name) { manager.setGroup([tunnel.id], to: name) }.disabled(name == current)
            }
            Button("未分组") { manager.setGroup([tunnel.id], to: "") }.disabled(current.isEmpty)
            Divider()
            Button("新分组…") { newGroup(for: tunnel) }
        }
        Divider()
        Button("删除…", role: .destructive) { pendingDeletion = tunnel }
    }
}

/// A group's title row: fold, name, how many run and their traffic, then 启动本组 / 停止本组 and ⋯.
private struct TunnelGroupHeader: View {
    let manager: SSHTunnelManager
    let group: SSHTunnelGroups.Group
    let folded: Bool
    let toggleFold: () -> Void
    let stop: () -> Void
    let rename: () -> Void
    let delete: () -> Void
    @SoleilReduceMotion private var reduceMotion

    var body: some View {
        let running = group.tunnels.filter { manager.status($0.id) == .running }
        let counters = running.compactMap { manager.counters[$0.id] }
        HStack(spacing: 10) {
            Button {
                withAnimation(reduceMotion ? nil : SoleilMotion.quick) { toggleFold() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .rotationEffect(.degrees(folded ? 0 : 90))
                    Text(group.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(SoleilTheme.secondaryText)
            .accessibilityLabel("\(group.title)，\(folded ? "已折叠" : "已展开")")
            Text("\(running.count)/\(group.tunnels.count) 运行中")
                .font(.caption.monospacedDigit())
                .foregroundStyle(SoleilTheme.secondaryText)
            if !counters.isEmpty {
                let active = counters.reduce(0) { $0 + $1.active }
                let up = counters.reduce(Int64(0)) { $0 + $1.bytesOut }
                let down = counters.reduce(Int64(0)) { $0 + $1.bytesIn }
                Text("\(active) 个连接 · ↑\(Self.bytes(up))  ↓\(Self.bytes(down))")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .contentTransition(.numericText())
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            Button("启动本组") { manager.startGroup(group.name) }
                .disabled(!group.tunnels.contains { !manager.status($0.id).isActive })
            Button("停止本组", action: stop)
                .disabled(!group.tunnels.contains { manager.status($0.id).isActive })
            Menu {
                if !group.name.isEmpty { Button("重命名分组…", action: rename) }
                Button("本组全部开机自动建立") { manager.setAutostart(group: group.name, true) }
                    .disabled(group.tunnels.allSatisfy(\.autostart))
                Button("本组全部取消开机自动建立") { manager.setAutostart(group: group.name, false) }
                    .disabled(!group.tunnels.contains(where: \.autostart))
                if !group.name.isEmpty {
                    Divider()
                    Button("解散分组") { manager.renameGroup(group.name, to: "") }
                    Button("删除本组…", role: .destructive, action: delete)
                }
            } label: {
                Image(systemName: "ellipsis.circle")
            }
            .accessibilityLabel("\(group.title)的操作")
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("本组操作")
        }
        .buttonStyle(.borderless)
        .controlSize(.small)
        .padding(.top, 2)
    }

    static func bytes(_ value: Int64) -> String { ByteCountFormatter.string(fromByteCount: value, countStyle: .binary) }
}

/// No tunnel yet: the 新建 button, and one card per common kind that opens the editor on it.
private struct TunnelsEmptyView: View {
    let create: (SSHTunnelDefinition.Kind) -> Void

    private struct Quick: Identifiable {
        let kind: SSHTunnelDefinition.Kind
        let title: String
        let help: String
        var id: SSHTunnelDefinition.Kind { kind }
    }

    private let quick = [
        Quick(kind: .local, title: "本地转发", help: "服务器一侧的端口转发到本机"),
        Quick(kind: .remote, title: "远程转发", help: "本机端口转发到服务器"),
        Quick(kind: .socks, title: "SOCKS 代理", help: "本机代理，经服务器出口"),
        Quick(kind: .reverseProxy, title: "反向代理", help: "服务器代理，经本机出口"),
    ]

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(SoleilTheme.accent.opacity(0.14))
                    .frame(width: 52, height: 52)
                    .overlay {
                        Image(systemName: MainPage.tunnels.symbol)
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(SoleilTheme.accent)
                    }
                    .accessibilityHidden(true)
                Text("还没有隧道").font(.title3.weight(.semibold))
                Button { create(.local) } label: { Label("新建隧道", systemImage: "plus") }
                    .buttonStyle(.headerPrimary)
                LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                    ForEach(quick) { item in
                        QuickTunnelCard(kind: item.kind, title: item.title) { create(item.kind) }
                            .help(item.help)
                    }
                }
                .frame(maxWidth: 520)
                .padding(.top, 14)
            }
            .padding(.top, 56)
            .padding(.horizontal, SoleilTheme.gridPadding)
            .frame(maxWidth: .infinity)
        }
    }
}

private struct QuickTunnelCard: View {
    let kind: SSHTunnelDefinition.Kind
    let title: String
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                TunnelKindBadge(kind: kind, color: SoleilTheme.accent)
                Text(title).font(.callout.weight(.semibold))
                TunnelFlag(kind: kind)
                Spacer(minLength: 4)
                Image(systemName: "plus")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isHovering ? SoleilTheme.accent : SoleilTheme.secondaryText)
            }
            .padding(.horizontal, 12)
            .frame(height: 52)
            .modifier(MachineCardChrome(isHovering: isHovering, isSelected: false, padding: 0))
        }
        .buttonStyle(.plain)
        .onHover { isHovering = $0 }
        .animation(SoleilMotion.hover, value: isHovering)
    }
}

/// The kind as a badge: down into this Mac, up onto the server, a globe for proxies.
struct TunnelKindBadge: View {
    let kind: SSHTunnelDefinition.Kind
    let color: Color
    var size: CGFloat = 30

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * SoleilTheme.avatarCornerRatio, style: .continuous)
        shape.fill(color.opacity(0.16))
            .overlay(shape.strokeBorder(color.opacity(0.28), lineWidth: 1))
            .frame(width: size, height: size)
            .overlay {
                Image(systemName: symbol)
                    .font(.system(size: size * 0.45, weight: .semibold))
                    .foregroundStyle(color)
            }
            .accessibilityHidden(true)
    }

    private var symbol: String {
        switch kind {
        case .local: "arrow.down"
        case .remote: "arrow.up"
        case .socks, .http, .mixed: "globe"
        case .reverseProxy: "arrow.uturn.backward"
        }
    }
}

/// A faint green light crossing a tunnel's row every 2.4 s while data goes through it; only while
/// Soleil is the active app, never under Reduce Motion.
private struct TunnelFlowSweep: View {
    @SoleilReduceMotion private var reduceMotion
    @Environment(\.appearsActive) private var appearsActive

    var body: some View {
        if !reduceMotion {
            TimelineView(.animation(paused: !appearsActive)) { context in
                GeometryReader { proxy in
                    let width = proxy.size.width
                    let band = width * 0.35
                    let phase = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 2.4) / 2.4
                    LinearGradient(colors: [SoleilTheme.reachabilityOnline.opacity(0),
                                            SoleilTheme.reachabilityOnline.opacity(0.09),
                                            SoleilTheme.reachabilityOnline.opacity(0)],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(width: band)
                        .offset(x: -band + (width + band) * phase)
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }
}

/// "-L", "-R", "-D"… in a small monospaced capsule.
struct TunnelFlag: View {
    let kind: SSHTunnelDefinition.Kind

    var body: some View {
        Text(kind.flag)
            .font(.system(.caption2, design: .monospaced).weight(.semibold))
            .foregroundStyle(SoleilTheme.secondaryText)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule().fill(Color.primary.opacity(0.07)))
            .fixedSize()
    }
}

/// Copy actions that depend on the kind: proxy address, PAC address, server shell settings.
struct TunnelCopyCommands: View {
    let manager: SSHTunnelManager
    let tunnel: SSHTunnelDefinition

    var body: some View {
        switch tunnel.kind {
        case .local:
            Button("复制本机地址") { copy(SSHTunnelDefinition.hostPortText(localHost, tunnel.listenPort)) }
        case .socks, .mixed:
            Button("复制 SOCKS 代理地址") { copy("socks5h://" + SSHTunnelDefinition.hostPortText(localHost, tunnel.listenPort)) }
            if tunnel.kind == .mixed { httpCommands }
        case .http:
            httpCommands
        case .reverseProxy:
            Button("复制服务器上的代理设置") {
                Task {
                    if let text = await manager.proxyExport(tunnel) { copy(text) }
                    else { manager.alert = "读不到钥匙串里的代理密码。" }
                }
            }
            if tunnel.requiresAuth {
                Button("重新生成密码") { manager.regeneratePassword(tunnel) }
            }
        case .remote:
            EmptyView()
        }
    }

    @ViewBuilder
    private var httpCommands: some View {
        Button("复制 HTTP 代理地址") { copy("http://" + SSHTunnelDefinition.hostPortText(localHost, tunnel.listenPort)) }
        if tunnel.servesPAC {
            Button("复制 PAC 地址") { copy("http://" + SSHTunnelDefinition.hostPortText(localHost, tunnel.listenPort) + "/proxy.pac") }
        }
    }

    private var localHost: String {
        SSHTunnelDefinition.isWildcardBind(tunnel.bindAddress) || tunnel.bindAddress == "localhost" ? "127.0.0.1" : tunnel.bindAddress
    }

    private func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}

/// One tunnel as a card row: its kind badge in the state's colour, name and route, live traffic,
/// and a resident 启动 / 停止. 编辑 and ⋯ appear on hover.
struct TunnelRow<Menu: View>: View {
    let manager: SSHTunnelManager
    let tunnel: SSHTunnelDefinition
    var isSelected = false
    let edit: () -> Void
    @ViewBuilder let menu: () -> Menu
    @State private var isHovering = false
    /// Bytes went through within the last few seconds.
    @State private var flowing = false
    @State private var flowAt = Date.distantPast

    private var showsHoverControls: Bool { isHovering || isSelected }

    private var bytesMoved: Int64 {
        manager.counters[tunnel.id].map { $0.bytesIn + $0.bytesOut } ?? 0
    }

    var body: some View {
        let status = manager.status(tunnel.id)
        HStack(spacing: 12) {
            TunnelKindBadge(kind: tunnel.kind, color: color(status))
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(tunnel.displayName).font(SoleilTheme.cardTitle).lineLimit(1)
                    TunnelFlag(kind: tunnel.kind)
                    Text(tunnel.host).font(.caption).foregroundStyle(SoleilTheme.secondaryText).lineLimit(1)
                    if tunnel.autostart {
                        Image(systemName: "bolt.fill").font(.caption2).foregroundStyle(SoleilTheme.secondaryText)
                            .help("开机自动建立")
                    }
                }
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    statusLine(status)
                }
                .font(.caption)
                .lineLimit(1)
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            if let counters = manager.counters[tunnel.id], status == .running {
                VStack(alignment: .trailing, spacing: 2) {
                    Text("\(counters.active) 个连接")
                    Text("↑\(bytes(counters.bytesOut))  ↓\(bytes(counters.bytesIn))")
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(SoleilTheme.secondaryText)
                .contentTransition(.numericText())
                .fixedSize()
            }
            SSHHostCornerControls(alias: tunnel.displayName, edit: edit, menu: menu)
                .opacity(showsHoverControls ? 1 : 0)
                .allowsHitTesting(showsHoverControls)
                .accessibilityHidden(!showsHoverControls)
            Button(status.isActive ? "停止" : "启动") { manager.toggle(tunnel.id) }
                .buttonStyle(.card(status.isActive ? .quiet : .primary, emphasized: showsHoverControls && !status.isActive))
        }
        .padding(.horizontal, 12)
        .frame(height: SoleilTheme.rowCardHeight)
        .modifier(MachineCardChrome(isHovering: isHovering, isSelected: isSelected, padding: 0))
        .overlay {
            if flowing {
                TunnelFlowSweep()
                    .clipShape(RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius, style: .continuous))
                    .transition(.opacity)
            }
        }
        .onChange(of: bytesMoved) { old, new in
            if new > old { flowAt = .now }
        }
        .task(id: flowAt) {
            guard flowAt != .distantPast else { return }
            withAnimation(SoleilMotion.page) { flowing = true }
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled { withAnimation(SoleilMotion.page) { flowing = false } }
        }
        .onHover { isHovering = $0 }
        .animation(SoleilMotion.hover, value: isHovering)
        .animation(SoleilMotion.hover, value: isSelected)
        .help("24 小时 \(bytes(total(24)))　7 天 \(bytes(total(24 * 7)))　30 天 \(bytes(total(24 * 30)))")
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(tunnel.displayName)，\(status.title)")
    }

    @ViewBuilder
    private func statusLine(_ status: SSHTunnelManager.Status) -> some View {
        switch status {
        case .starting:
            HStack(spacing: 5) {
                HandshakeDots()
                Text("正在建立").foregroundStyle(SoleilTheme.secondaryText)
            }
        case .waiting(_, let at, let reason):
            let seconds = max(0, Int(at.timeIntervalSinceNow.rounded()))
            Text("\(reason) · \(seconds) 秒后重连").foregroundStyle(SoleilTheme.warning)
        case .needsLogin(let message):
            Text(message).foregroundStyle(SoleilTheme.warning)
        case .failed(let message):
            Text(message).foregroundStyle(SoleilTheme.danger)
        case .running, .stopped:
            Text(tunnel.summary)
                .font(SoleilTheme.address)
                .foregroundStyle(SoleilTheme.secondaryText)
                .truncationMode(.middle)
        }
    }

    private func total(_ hours: Int) -> Int64 { manager.traffic.total(tunnel.id, lastHours: hours) }

    private func color(_ status: SSHTunnelManager.Status) -> Color {
        switch status {
        case .running: SoleilTheme.reachabilityOnline
        case .starting, .waiting, .needsLogin: SoleilTheme.warning
        case .failed: SoleilTheme.danger
        case .stopped: SoleilTheme.secondaryText
        }
    }

    private func bytes(_ value: Int64) -> String {
        value == 0 ? "0" : ByteCountFormatter.string(fromByteCount: value, countStyle: .binary)
    }
}

struct TunnelEditorSheet: View {
    let manager: SSHTunnelManager
    @State var tunnel: SSHTunnelDefinition
    let isNew: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var listenText = ""
    @State private var targetText = ""

    var body: some View {
        VStack(spacing: 0) {
            Form {
                TextField("名称", text: $tunnel.name, prompt: Text("可选"))
                TunnelGroupField(group: $tunnel.group, names: SSHTunnelGroups.names(manager.tunnels))
                Picker("SSH 主机", selection: $tunnel.host) {
                    if !manager.tool.records.contains(where: { $0.alias == tunnel.host }) {
                        Text(tunnel.host.isEmpty ? "请选择" : tunnel.host).tag(tunnel.host)
                    }
                    ForEach(manager.tool.records, id: \.alias) { record in
                        Text(record.alias).tag(record.alias)
                    }
                }
                Picker("类型", selection: $tunnel.kind) {
                    ForEach(SSHTunnelDefinition.Kind.allCases, id: \.self) { kind in
                        Text("\(kind.title)（\(kind.flag)）").tag(kind)
                    }
                }
                Section(tunnel.kind.listensOnServer ? "服务器上监听" : "本机监听") {
                    Picker("地址", selection: $tunnel.bindAddress) {
                        Text("仅本机 127.0.0.1").tag("127.0.0.1")
                        Text("所有网卡 0.0.0.0").tag("0.0.0.0")
                        if !["127.0.0.1", "0.0.0.0"].contains(tunnel.bindAddress) {
                            Text(tunnel.bindAddress).tag(tunnel.bindAddress)
                        }
                    }
                    TextField("端口", text: $listenText, prompt: Text("例如 8080"))
                }
                if tunnel.kind.hasTarget {
                    Section(tunnel.kind == .local ? "目标（从服务器看）" : "目标（从本机看）") {
                        TextField("地址", text: $tunnel.targetHost)
                        TextField("端口", text: $targetText, prompt: Text("例如 22"))
                    }
                }
                if tunnel.kind == .http || tunnel.kind == .mixed {
                    Toggle("提供 PAC 文件（/proxy.pac）", isOn: $tunnel.servesPAC)
                }
                if tunnel.kind == .reverseProxy {
                    Toggle("需要用户名和密码", isOn: $tunnel.requiresAuth)
                    if tunnel.requiresAuth {
                        TextField("用户名", text: $tunnel.username)
                    }
                }
                Toggle("开机自动建立", isOn: $tunnel.autostart)
                let issues = validated.validationIssues()
                if !issues.isEmpty, !(listenText.isEmpty && isNew) {
                    ForEach(issues, id: \.self) { issue in
                        Label(issue, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(SoleilTheme.warning)
                    }
                }
            }
            .formStyle(.grouped)
            HStack {
                Spacer()
                Button("取消", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(isNew ? "添加" : "保存") {
                    manager.save(validated)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(!validated.validationIssues().isEmpty)
            }
            .padding()
        }
        .frame(width: 460, height: 560)
        .onAppear {
            listenText = tunnel.listenPort > 0 ? String(tunnel.listenPort) : ""
            targetText = tunnel.targetPort > 0 ? String(tunnel.targetPort) : ""
        }
        .onChange(of: tunnel.kind) { _, kind in
            if kind == .reverseProxy || kind == .remote { tunnel.bindAddress = "127.0.0.1" }
            if listenText.isEmpty, TunnelsPage.defaultPort(kind) > 0 {
                listenText = String(TunnelsPage.defaultPort(kind))
            }
        }
    }

    private var validated: SSHTunnelDefinition {
        var result = tunnel
        result.name = tunnel.name.trimmingCharacters(in: .whitespaces)
        result.group = SSHTunnelGroups.normalized(tunnel.group)
        result.targetHost = tunnel.targetHost.trimmingCharacters(in: .whitespaces)
        result.username = tunnel.username.trimmingCharacters(in: .whitespaces)
        result.listenPort = Int(listenText.trimmingCharacters(in: .whitespaces)) ?? 0
        result.targetPort = Int(targetText.trimmingCharacters(in: .whitespaces)) ?? 0
        return result
    }
}

/// The editor's 分组: type a name, or pick one already in use.
private struct TunnelGroupField: View {
    @Binding var group: String
    let names: [String]

    var body: some View {
        HStack(spacing: 6) {
            TextField("分组", text: $group, prompt: Text("未分组"))
            if !names.isEmpty {
                Menu {
                    ForEach(names, id: \.self) { name in Button(name) { group = name } }
                    Divider()
                    Button("未分组") { group = "" }
                } label: {
                    Image(systemName: "chevron.up.chevron.down")
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("选择已有分组")
                .accessibilityLabel("选择已有分组")
            }
        }
    }
}
