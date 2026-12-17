import AppKit
import SoleilCore
import Observation
import SwiftTerm
import SwiftUI

// MARK: Notebook model

@Observable
@MainActor
final class NotebookModel {
    private(set) var items: [NotebookItem] = []
    private let store = SSHToolStore<[NotebookItem]>(name: "ssh-notebook.json")
    let secretStore: any SecretStore
    var alert: String?
    /// Password items with a Keychain entry (read in the background).
    private(set) var storedPasswords: Set<UUID> = []

    init(secretStore: any SecretStore) {
        self.secretStore = secretStore
        items = store.load() ?? []
        refreshStoredPasswords()
    }

    func items(for alias: String?) -> [NotebookItem] {
        items.filter { $0.applies(to: alias) }.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }

    func save(_ item: NotebookItem, password: String? = nil) {
        var item = item
        item.updatedAt = Date()
        if item.kind == .password { item.body = "" }
        if let index = items.firstIndex(where: { $0.id == item.id }) { items[index] = item } else { items.append(item) }
        if item.kind == .password, let password, !password.isEmpty {
            let store = secretStore
            let saved = item
            storedPasswords.insert(item.id)
            // Off the main thread: a pending Keychain prompt must not freeze the UI.
            Task.detached(priority: .userInitiated) {
                do {
                    try store.write(account: saved.secretAccount, password: password, binding: saved.secretBinding,
                                    label: "Soleil 笔记本：\(saved.title)")
                } catch {
                    await MainActor.run {
                        self.storedPasswords.remove(saved.id)
                        self.alert = "没能把密码存进钥匙串：\(error.localizedDescription)"
                    }
                }
            }
        }
        persist()
    }

    func delete(_ item: NotebookItem) {
        items.removeAll { $0.id == item.id }
        if item.kind == .password {
            storedPasswords.remove(item.id)
            let store = secretStore
            let account = item.secretAccount
            Task.detached(priority: .utility) { try? store.delete(account: account) }
        }
        persist()
    }

    private func refreshStoredPasswords() {
        let store = secretStore
        let items = self.items.filter { $0.kind == .password }
        Task.detached(priority: .utility) {
            let found = Set(items.filter { (try? store.binding(account: $0.secretAccount)) == $0.secretBinding }.map(\.id))
            await MainActor.run { self.storedPasswords = found }
        }
    }

    private func persist() {
        do { try store.save(items) } catch { alert = "保存笔记本失败：\(error.localizedDescription)" }
    }

    /// The saved password, after Touch ID when that is on.
    func password(for item: NotebookItem) async -> String? {
        let gate = SSHHostConnection.stableID(item.secretAccount)
        guard await SavedPasswordUnlock.allowsRead(gate, device: item.title, unattended: false) else { return nil }
        let store = secretStore
        let account = item.secretAccount
        let binding = item.secretBinding
        return await StartupSavedPasswords.readOnWorker {
            guard let saved = try? store.read(account: account, intent: .userInitiated), saved.binding == binding else {
                return nil
            }
            return saved.password
        }
    }

    func hasPassword(_ item: NotebookItem) -> Bool { storedPasswords.contains(item.id) }
}

// MARK: Terminal window

struct TerminalWindowView: View {
    let windowID: UUID
    let workspace: TerminalWorkspace
    let notebook: NotebookModel
    @Environment(\.dismissWindow) private var dismissWindow

    var body: some View {
        Group {
            if let window = workspace.window(windowID) {
                TerminalWindowContent(window: window, workspace: workspace, notebook: notebook)
                    .onChange(of: window.tabs.isEmpty) { _, empty in
                        if empty { dismissWindow(id: AppDelegate.terminalWindowID, value: windowID) }
                    }
            } else {
                ContentUnavailableView("终端已关闭", systemImage: "terminal")
            }
        }
        .onDisappear { workspace.windowClosed(windowID) }
    }
}

private struct TerminalWindowContent: View {
    @Bindable var window: TerminalWindowModel
    let workspace: TerminalWorkspace
    let notebook: NotebookModel

    var body: some View {
        VStack(spacing: 0) {
            if window.tabs.count > 1 {
                TerminalTabBar(window: window, workspace: workspace)
                Divider()
            }
            if let tab = window.selectedTab {
                TerminalLayoutView(layout: tab.layout, tab: tab, workspace: workspace)
                    .id(tab.id)
            }
        }
        .navigationTitle(window.selectedTab?.title ?? "终端")
        .inspector(isPresented: $window.showsNotebook) {
            NotebookPanel(notebook: notebook, alias: window.selectedTab?.focusedPane?.alias) { text in
                guard let pane = window.selectedTab?.focusedPane else { return }
                pane.view.send(txt: text)
                pane.view.window?.makeFirstResponder(pane.view)
            }
            .inspectorColumnWidth(min: 240, ideal: 280, max: 400)
        }
        .toolbar {
            ToolbarItemGroup {
                Menu {
                    ForEach(workspace.tool.records) { record in
                        Button(record.alias) { workspace.addTab(record.alias, to: window) }
                    }
                } label: {
                    Label("新标签", systemImage: "plus")
                } primaryAction: {
                    if let alias = window.selectedTab?.focusedPane?.alias { workspace.addTab(alias, to: window) }
                }
                .help("新标签（⌘T）")
                Button { workspace.split(window, axis: .horizontal) } label: {
                    Label("左右分屏", systemImage: "rectangle.split.2x1")
                }
                .help("左右分屏（⌘D）")
                Button { workspace.split(window, axis: .vertical) } label: {
                    Label("上下分屏", systemImage: "rectangle.split.1x2")
                }
                .help("上下分屏（⇧⌘D）")
                Button { find() } label: { Label("搜索", systemImage: "magnifyingglass") }
                    .help("在输出里搜索（⌘F）")
                Toggle(isOn: $window.showsNotebook) { Label("笔记本", systemImage: "book.closed") }
                    .help("笔记本")
            }
        }
        .focusedSceneValue(\.terminalWindow, window)
        .background(WindowActivityObserver { workspace.lastActive = window.id })
    }

    private func find() {
        guard let view = window.selectedTab?.focusedPane?.view else { return }
        let item = NSMenuItem()
        item.tag = Int(NSFindPanelAction.showFindPanel.rawValue)
        view.window?.makeFirstResponder(view)
        view.performFindPanelAction(item)
    }
}

private struct TerminalTabBar: View {
    let window: TerminalWindowModel
    let workspace: TerminalWorkspace

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 2) {
                ForEach(window.tabs) { tab in
                    let selected = tab.id == window.selectedTab?.id
                    HStack(spacing: 6) {
                        Text(tab.title).lineLimit(1)
                        Button { workspace.closeTab(tab, in: window) } label: {
                            Image(systemName: "xmark").font(.caption2)
                        }
                        .buttonStyle(.plain)
                        .help("关闭标签")
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(selected ? Color.primary.opacity(0.1) : .clear, in: RoundedRectangle(cornerRadius: 6))
                    .contentShape(Rectangle())
                    .onTapGesture { window.selected = tab.id }
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
        }
    }
}

private struct TerminalLayoutView: View {
    let layout: TerminalLayout
    let tab: TerminalTab
    let workspace: TerminalWorkspace

    var body: some View {
        switch layout {
        case .pane(let pane):
            TerminalPaneView(pane: pane, focused: tab.focused == pane.id && tab.panes.count > 1,
                             close: { workspace.close(pane) })
        case .split(let axis, let children):
            if axis == .horizontal {
                HSplitView {
                    ForEach(Array(children.enumerated()), id: \.offset) { _, child in
                        TerminalLayoutView(layout: child, tab: tab, workspace: workspace)
                    }
                }
            } else {
                VSplitView {
                    ForEach(Array(children.enumerated()), id: \.offset) { _, child in
                        TerminalLayoutView(layout: child, tab: tab, workspace: workspace)
                    }
                }
            }
        }
    }
}

private struct TerminalPaneView: View {
    let pane: SSHTerminalPane
    let focused: Bool
    let close: () -> Void

    var body: some View {
        ZStack(alignment: .top) {
            TerminalHost(view: pane.view)
                .frame(minWidth: 200, minHeight: 120)
            overlay
        }
        .overlay {
            if focused { Rectangle().stroke(SoleilTheme.accent.opacity(0.6), lineWidth: 1) }
        }
    }

    @ViewBuilder
    private var overlay: some View {
        VStack(spacing: 6) {
            switch pane.state {
            case .starting:
                notice { ProgressView().controlSize(.small); Text("正在登录 \(pane.alias)…") }
            case .reconnecting(let attempt):
                notice {
                    ProgressView().controlSize(.small)
                    Text("连接断开，正在重新接回（第 \(attempt) 次）")
                    Button("立即重试") { pane.restart() }
                }
            case .ended(let code):
                notice {
                    Text(code.map { "会话已结束（退出码 \($0)）" } ?? "会话已结束")
                    Button("重新连接") { pane.restart() }
                    Button("关闭", action: close)
                }
            case .failed(let message):
                notice {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(SoleilTheme.warning)
                    Text(message).lineLimit(3)
                    Button("重试") { pane.restart() }
                    Button("关闭", action: close)
                }
            case .running:
                EmptyView()
            }
            if let banner = pane.banner {
                notice {
                    Text(banner).lineLimit(2)
                    Button { pane.banner = nil } label: { Image(systemName: "xmark") }.buttonStyle(.plain)
                }
            }
        }
        .padding(8)
    }

    private func notice<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        HStack(spacing: 8) { content() }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .soleilGlass(in: RoundedRectangle(cornerRadius: 8))
    }
}

/// Hosts the pane's own SwiftTerm view, so it survives SwiftUI updates and layout changes.
private struct TerminalHost: NSViewRepresentable {
    let view: SoleilTerminalView

    func makeNSView(context: Context) -> NSView {
        let container = NSView()
        attach(to: container)
        return container
    }

    func updateNSView(_ container: NSView, context: Context) {
        if view.superview !== container { attach(to: container) }
    }

    private func attach(to container: NSView) {
        view.removeFromSuperview()
        view.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            view.topAnchor.constraint(equalTo: container.topAnchor),
            view.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        DispatchQueue.main.async { if container.window != nil { container.window?.makeFirstResponder(view) } }
    }
}

/// Calls `action` whenever its window becomes key.
struct WindowActivityObserver: NSViewRepresentable {
    let action: () -> Void

    func makeNSView(context: Context) -> NSView {
        let view = ObserverView()
        view.action = action
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) { (nsView as? ObserverView)?.action = action }

    final class ObserverView: NSView {
        var action: (() -> Void)?
        private var token: NSObjectProtocol?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let token { NotificationCenter.default.removeObserver(token) }
            guard let window else { return }
            token = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: window,
                                                           queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.action?() }
            }
        }
    }
}

// MARK: Commands

struct TerminalWindowFocusKey: FocusedValueKey {
    typealias Value = TerminalWindowModel
}

extension FocusedValues {
    var terminalWindow: TerminalWindowModel? {
        get { self[TerminalWindowFocusKey.self] }
        set { self[TerminalWindowFocusKey.self] = newValue }
    }
}

/// 终端 menu: ⌘T, ⌘D, ⇧⌘D, ⌥⌘B.
struct TerminalCommands: View {
    let workspace: TerminalWorkspace
    @FocusedValue(\.terminalWindow) private var window

    var body: some View {
        Button("新标签") {
            if let window, let alias = window.selectedTab?.focusedPane?.alias { workspace.addTab(alias, to: window) }
        }
        .keyboardShortcut("t")
        .disabled(window == nil)
        Button("左右分屏") { if let window { workspace.split(window, axis: .horizontal) } }
            .keyboardShortcut("d")
            .disabled(window == nil)
        Button("上下分屏") { if let window { workspace.split(window, axis: .vertical) } }
            .keyboardShortcut("d", modifiers: [.command, .shift])
            .disabled(window == nil)
        Button("关闭当前面板") {
            if let pane = window?.selectedTab?.focusedPane { workspace.close(pane) }
        }
        .keyboardShortcut("w", modifiers: [.command, .shift])
        .disabled(window == nil)
        Divider()
        Button("笔记本") { window?.showsNotebook.toggle() }
            .keyboardShortcut("b", modifiers: [.command, .option])
            .disabled(window == nil)
        Button("重新读取 SSH 配置") { workspace.tool.reload() }
            .keyboardShortcut("r", modifiers: [.command, .shift])
        let panes = workspace.allPanes
        if !panes.isEmpty {
            Divider()
            Section("已打开的终端") {
                ForEach(panes) { pane in
                    Button(pane.title == pane.alias ? pane.alias : "\(pane.title) · \(pane.alias)") { workspace.focus(pane) }
                }
            }
        }
    }
}

// MARK: Notebook

/// The notebook beside a terminal: click a command to send it to the focused pane.
struct NotebookPanel: View {
    let notebook: NotebookModel
    let alias: String?
    let send: (String) -> Void
    @State private var filling: NotebookItem?
    @State private var editing: NotebookItem?
    @State private var page = 0

    var body: some View {
        let all = notebook.items(for: alias)
        let paging = Paging(total: all.count, size: Paging.listSize, requested: page)
        let groups = paging.groups(NotebookItem.Kind.allCases.map { kind in (kind, all.filter { $0.kind == kind }) },
                                   count: { $0.1.count }, cut: { ($0.0, Array($0.1[$1])) })
        return VStack(spacing: 0) {
        List {
            ForEach(groups, id: \.0) { kind, items in
                if !items.isEmpty {
                    Section(kind.title) {
                        ForEach(items) { item in
                            NotebookRow(item: item)
                                .contentShape(Rectangle())
                                .onTapGesture { use(item) }
                                .contextMenu {
                                    Button(item.kind == .note ? "发送到终端" : "发送") { use(item) }
                                    Button("编辑…") { editing = item }
                                    Button("删除", role: .destructive) { notebook.delete(item) }
                                }
                        }
                    }
                }
            }
        }
        .id(paging.page)
        PageBar(page: $page, paging: paging)
        }
        .overlay {
            if notebook.items(for: alias).isEmpty {
                ContentUnavailableView("笔记本是空的", systemImage: "book.closed")
            }
        }
        .safeAreaInset(edge: .bottom) {
            HStack {
                Menu {
                    ForEach(NotebookItem.Kind.allCases, id: \.self) { kind in
                        Button("新建\(kind.title)") { editing = NotebookItem(kind: kind, title: "", host: alias) }
                    }
                } label: { Label("新建", systemImage: "plus") }
                    .fixedSize()
                Spacer()
            }
            .padding(8)
        }
        .sheet(item: $filling) { item in
            NotebookFillSheet(item: item) { send($0 + "\r") }
        }
        .sheet(item: $editing) { item in
            NotebookEditorSheet(notebook: notebook, item: item)
        }
    }

    private func use(_ item: NotebookItem) {
        switch item.kind {
        case .command:
            if item.parameters.isEmpty { send(item.body + "\r") } else { filling = item }
        case .note:
            send(item.body)
        case .password:
            Task {
                if let password = await notebook.password(for: item) { send(password + "\r") }
            }
        }
    }
}

private struct NotebookRow: View {
    let item: NotebookItem

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(item.title.isEmpty ? "未命名" : item.title)
            if item.kind != .password, !item.body.isEmpty {
                Text(item.body)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(2)
            }
        }
    }
}

struct NotebookFillSheet: View {
    let item: NotebookItem
    let send: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var values: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(item.title).font(.headline)
            Form {
                ForEach(item.parameters, id: \.self) { name in
                    TextField(name, text: Binding(get: { values[name] ?? "" }, set: { values[name] = $0 }))
                }
            }
            Text(item.filled(values))
                .font(.system(.body, design: .monospaced))
                .textSelection(.enabled)
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("发送") {
                    send(item.filled(values))
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(16)
        .frame(width: 420)
    }
}

struct NotebookEditorSheet: View {
    let notebook: NotebookModel
    @State var item: NotebookItem
    @Environment(\.dismiss) private var dismiss
    @State private var password = ""

    init(notebook: NotebookModel, item: NotebookItem) {
        self.notebook = notebook
        _item = State(initialValue: item)
    }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Picker("类型", selection: $item.kind) {
                    ForEach(NotebookItem.Kind.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                TextField("标题", text: $item.title)
                Picker("主机", selection: $item.host) {
                    Text("所有主机").tag(String?.none)
                    if let host = item.host { Text(host).tag(String?.some(host)) }
                }
                if item.kind == .password {
                    SecureField(notebook.hasPassword(item) ? "新密码（留空不改）" : "密码", text: $password)
                } else {
                    TextEditor(text: $item.body)
                        .font(.system(.body, design: .monospaced))
                        .frame(minHeight: 120)
                }
            }
            .formStyle(.grouped)
            Divider()
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("保存") {
                    notebook.save(item, password: password)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(item.title.trimmingCharacters(in: .whitespaces).isEmpty
                          || (item.kind == .password && password.isEmpty && !notebook.hasPassword(item)))
            }
            .padding(12)
        }
        .frame(width: 460, height: 380)
    }
}

/// The SSH tool's 笔记本 page: every item, for managing them; filter by kind, search, copy in one
/// click.
struct NotebookPage: View {
    let notebook: NotebookModel
    let tool: SSHToolModel
    @State private var editing: NotebookItem?
    @State private var filter: NotebookFilter = .all
    @State private var search = ""
    @State private var listPage = 0
    @FocusState private var searchFocused: Bool

    enum NotebookFilter: Hashable, CaseIterable {
        case all, command, note, password

        var kind: NotebookItem.Kind? {
            switch self {
            case .all: nil
            case .command: .command
            case .note: .note
            case .password: .password
            }
        }

        var title: String { kind?.title ?? "全部" }
    }

    private func matches(_ item: NotebookItem) -> Bool {
        search.isEmpty || [item.title, item.kind == .password ? "" : item.body, item.host ?? ""]
            .contains { $0.localizedCaseInsensitiveContains(search) }
    }

    private var shown: [NotebookItem] {
        notebook.items.filter { (filter.kind == nil || $0.kind == filter.kind) && matches($0) }
    }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.notebook.title, count: notebook.items.isEmpty ? nil : "\(notebook.items.count) 条") {
                PageSearchField(text: $search, prompt: "搜索标题、内容、主机", isFocused: $searchFocused)
                HeaderSplitButton(title: "新建\((filter.kind ?? .command).title)", action: {
                    editing = NotebookItem(kind: filter.kind ?? .command, title: "")
                }) {
                    ForEach(NotebookItem.Kind.allCases, id: \.self) { kind in
                        Button("新建\(kind.title)") { editing = NotebookItem(kind: kind, title: "") }
                    }
                }
            } filters: {
                FilterPills(items: NotebookFilter.allCases, selection: $filter, title: \.title) { filter in
                    notebook.items.filter { filter.kind == nil || $0.kind == filter.kind }.count
                }
            }
            content
                .frame(maxHeight: .infinity)
        }
        .navigationTitle(MainPage.notebook.title)
        .focusedSceneValue(\.pageSearchFocus, PageSearchFocus(title: "查找笔记") { searchFocused = true })
        .sheet(item: $editing) { item in
            NotebookHostEditor(notebook: notebook, tool: tool, item: item)
        }
    }

    @ViewBuilder
    private var content: some View {
        if notebook.items.isEmpty {
            ContentUnavailableView {
                Label("笔记本是空的", systemImage: MainPage.notebook.symbol)
            } actions: {
                Button("新建指令") { editing = NotebookItem(kind: .command, title: "") }
                    .buttonStyle(.headerPrimary)
            }
        } else if shown.isEmpty {
            if search.isEmpty {
                ContentUnavailableView("没有\(filter.title)", systemImage: MainPage.notebook.symbol)
            } else {
                ContentUnavailableView.search(text: search)
            }
        } else {
            let groups = NotebookItem.Kind.allCases.map { kind in (kind, shown.filter { $0.kind == kind }) }
            let paging = Paging(total: shown.count, size: Paging.listSize, requested: listPage)
            let pageGroups = paging.groups(groups, count: { $0.1.count }, cut: { ($0.0, Array($0.1[$1])) })
            VStack(spacing: 0) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    ForEach(pageGroups, id: \.0) { kind, items in
                        if !items.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                if filter == .all {
                                    Text(kind.title)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(SoleilTheme.secondaryText)
                                }
                                LazyVStack(spacing: 0) {
                                    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                                        if index > 0 {
                                            Rectangle().fill(SoleilTheme.hairlineDivider).frame(height: 1).padding(.leading, 50)
                                        }
                                        NotebookCardRow(notebook: notebook, tool: tool, item: item,
                                                        edit: { editing = item })
                                    }
                                }
                                .modifier(SurfaceContainer())
                            }
                        }
                    }
                }
                .padding(SoleilTheme.gridPadding)
                .padding(.top, -6)
            }
            .id(paging.page)
            PageBar(page: $listPage, paging: paging)
            }
            .onChange(of: search) { listPage = 0 }
            .onChange(of: filter) { listPage = 0 }
        }
    }
}

/// One item: its kind's badge, title and host, a one-line preview (passwords masked), and copy.
private struct NotebookCardRow: View {
    let notebook: NotebookModel
    let tool: SSHToolModel
    let item: NotebookItem
    let edit: () -> Void
    @State private var hovering = false
    @State private var copied = false

    var body: some View {
        HStack(spacing: 10) {
            NotebookKindBadge(kind: item.kind)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(item.title.isEmpty ? "未命名" : item.title).font(.body.weight(.semibold)).lineLimit(1)
                    hostTag
                }
                if item.kind == .password {
                    Text(notebook.hasPassword(item) ? "••••••••" : "没有保存密码")
                        .font(SoleilTheme.address)
                        .foregroundStyle(SoleilTheme.secondaryText)
                } else if let line = item.body.split(separator: "\n", omittingEmptySubsequences: true).first {
                    Text(String(line))
                        .font(SoleilTheme.address)
                        .foregroundStyle(SoleilTheme.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            MoreMenuButton(name: item.title, menu: { menu })
                .opacity(hovering ? 1 : 0)
                .allowsHitTesting(hovering)
                .accessibilityHidden(!hovering)
            Button(action: copy) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(.card(.quiet))
            .disabled(item.kind == .password ? !notebook.hasPassword(item) : item.body.isEmpty)
            .help(copied ? "已复制" : "复制")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Color.primary.opacity(hovering ? 0.035 : 0))
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .animation(SoleilMotion.hover, value: hovering)
        .onTapGesture(count: 2, perform: edit)
        .contextMenu { menu }
    }

    @ViewBuilder
    private var hostTag: some View {
        if let host = item.host {
            HStack(spacing: 4) {
                MachineAvatar(host: host, color: tool.meta(host).avatarColor, size: 14)
                Text(host)
            }
            .font(.caption)
            .foregroundStyle(SoleilTheme.secondaryText)
            .fixedSize()
        } else {
            Text("所有主机")
                .font(.caption2.weight(.medium))
                .foregroundStyle(SoleilTheme.secondaryText)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(Capsule().fill(Color.primary.opacity(0.07)))
                .fixedSize()
        }
    }

    @ViewBuilder
    private var menu: some View {
        Button("复制", action: copy)
        Button("编辑…", action: edit)
        Divider()
        Button("删除", role: .destructive) { notebook.delete(item) }
    }

    private func copy() {
        Task {
            let concealed = item.kind == .password
            guard let text = concealed ? await notebook.password(for: item) : item.body, !text.isEmpty else { return }
            let board = NSPasteboard.general
            board.clearContents()
            board.setString(text, forType: .string)
            if concealed {
                // Clipboard managers skip it (nspasteboard.org), and it is taken back after a minute.
                board.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
                let mine = board.changeCount
                Task { @MainActor in
                    try? await Task.sleep(for: .seconds(60))
                    if board.changeCount == mine { board.clearContents() }
                }
            }
            copied = true
            try? await Task.sleep(for: .seconds(1.2))
            copied = false
        }
    }
}

/// 指令 a terminal in sky blue, 笔记 a page in amber, 密码 a key in green.
private struct NotebookKindBadge: View {
    let kind: NotebookItem.Kind

    var body: some View {
        let (symbol, color): (String, SwiftUI.Color) = switch kind {
        case .command: ("terminal", AvatarColor.sky.color)
        case .note: ("doc.text", AvatarColor.amber.color)
        case .password: ("key.fill", AvatarColor.emerald.color)
        }
        let shape = RoundedRectangle(cornerRadius: 28 * SoleilTheme.avatarCornerRatio, style: .continuous)
        shape.fill(color.opacity(0.16))
            .overlay(shape.strokeBorder(color.opacity(0.28), lineWidth: 1))
            .frame(width: 28, height: 28)
            .overlay {
                Image(systemName: symbol).font(.system(size: 13, weight: .semibold)).foregroundStyle(color)
            }
            .accessibilityHidden(true)
    }
}

/// The page's editor, with a host picker over every host.
private struct NotebookHostEditor: View {
    let notebook: NotebookModel
    let tool: SSHToolModel
    @State var item: NotebookItem
    @Environment(\.dismiss) private var dismiss
    @State private var password = ""

    init(notebook: NotebookModel, tool: SSHToolModel, item: NotebookItem) {
        self.notebook = notebook
        self.tool = tool
        _item = State(initialValue: item)
    }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Picker("类型", selection: $item.kind) {
                    ForEach(NotebookItem.Kind.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                TextField("标题", text: $item.title)
                Picker("主机", selection: $item.host) {
                    Text("所有主机").tag(String?.none)
                    ForEach(tool.records) { Text($0.alias).tag(String?.some($0.alias)) }
                }
                if item.kind == .password {
                    SecureField(notebook.hasPassword(item) ? "新密码（留空不改）" : "密码", text: $password)
                } else {
                    TextEditor(text: $item.body)
                        .font(.system(.body, design: .monospaced))
                        .frame(minHeight: 120)
                }
            }
            .formStyle(.grouped)
            Divider()
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("保存") {
                    notebook.save(item, password: password)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(item.title.trimmingCharacters(in: .whitespaces).isEmpty
                          || (item.kind == .password && password.isEmpty && !notebook.hasPassword(item)))
            }
            .padding(12)
        }
        .frame(width: 460, height: 380)
    }
}
