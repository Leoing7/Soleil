import AppKit
import SoleilCore
import SwiftUI

/// 显示 › 远程桌面 ⌃⌘1, SSH 主机 ⌃⌘2.
struct ToolCommands: View {
    @AppStorage(MainPage.settingsKey) private var page: MainPage = .devices
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        ForEach(Array([MainPage.devices, .sshHosts].enumerated()), id: \.element) { index, item in
            Toggle(item.title, isOn: Binding(get: { page == item }, set: { if $0 {
                page = item
                openWindow(id: AppDelegate.mainWindowID)
            } }))
            .keyboardShortcut(KeyEquivalent(Character(String(index + 1))), modifiers: [.control, .command])
        }
    }
}

/// What SSH host actions open elsewhere in the app.
struct SSHToolActions {
    var openTerminal: @MainActor (String) -> Void = { _ in }
    var openFiles: @MainActor (String) -> Void = { _ in }
    var connectDevice: @MainActor (UUID) -> Void = { _ in }
}

// MARK: Detail

struct SSHHostDetailView: View {
    let model: SSHToolModel
    let record: SSHHostRecord
    let actions: SSHToolActions
    let edit: () -> Void
    @State private var steps: [SSHHostDiagnosis.Step] = []
    @State private var diagnosing = false
    @State private var showsKeySetup = false

    private var meta: SSHHostMeta { model.meta(record.alias) }
    private var connection: SSHHostConnection? { model.existingConnection(record.alias) }

    var body: some View {
        Form {
            Section {
                HStack(spacing: 12) {
                    MachineAvatar(host: record.alias, color: meta.avatarColor)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(record.alias).font(.title3.weight(.semibold))
                        Text(record.summary).foregroundStyle(SoleilTheme.secondaryText).textSelection(.enabled)
                        if connection?.isReady == true {
                            Label("已登录", systemImage: "circle.fill")
                                .labelStyle(StatusDotLabelStyle(color: SoleilTheme.reachabilityOnline))
                                .font(.caption)
                        }
                    }
                    Spacer()
                }
                ActionRow {
                    Button { actions.openTerminal(record.alias) } label: { Label("终端", systemImage: "terminal") }
                        .buttonStyle(.borderedProminent)
                    Button { actions.openFiles(record.alias) } label: { Label("文件", systemImage: "folder") }
                    if let device = model.linkedDevice(for: record) {
                        Button { actions.connectDevice(device.id) } label: { Label("桌面", systemImage: "display") }
                            .help("连接远程桌面“\(device.name)”")
                    }
                    Spacer()
                    Button(action: edit) { Label("编辑…", systemImage: "pencil") }
                        .help(record.isEditable ? "编辑这台主机" : "Host 段写在 Include 文件或多名称的段里，只能改 Soleil 自己的设置")
                }
            }
            Section("连接") {
                LabeledContent("地址") { CopyableValue(value: record.resolvedHost) }
                LabeledContent("用户", value: record.resolvedUser.isEmpty ? "本机用户名" : record.resolvedUser)
                LabeledContent("端口", value: String(record.resolvedPort ?? 22))
                if !record.resolvedJump.isEmpty { LabeledContent("跳板机", value: record.resolvedJump) }
                if !record.entry.identityFile.isEmpty { LabeledContent("私钥", value: record.entry.identityFile) }
                LabeledContent("登录状态") { loginState }
                if let device = model.linkedDevice(for: record) {
                    LabeledContent("远程桌面") {
                        Button(device.name) { actions.connectDevice(device.id) }.buttonStyle(.link)
                    }
                }
                if !meta.group.isEmpty { LabeledContent("分组", value: meta.group) }
                if let agent = SSHAgentController.current, agent.operatingAliases.contains(record.alias) {
                    LabeledContent("Agent 正在操作") {
                        Button("停止") { agent.stopAgents(record.alias) }
                    }
                }
            }
            if !meta.note.isEmpty {
                Section("备注") { Text(meta.note).textSelection(.enabled) }
            }
            Section("诊断") {
                HStack {
                    Button(diagnosing ? "正在测试…" : "测试连接") { diagnose() }.disabled(diagnosing)
                    Button("配置免密登录…") { showsKeySetup = true }
                        .disabled(model.keySetups[record.alias]?.isRunning == true)
                    Spacer()
                }
                ForEach(steps) { step in
                    SSHDiagnosisRow(step: step, isTarget: step.id == steps.count - 1)
                }
                switch model.keySetups[record.alias] {
                case nil: EmptyView()
                case .running(let text): ProgressView(text).controlSize(.small)
                case .done(let text): Label(text, systemImage: "checkmark.circle").foregroundStyle(SoleilTheme.reachabilityOnline)
                case .failed(let text): Label(text, systemImage: "xmark.octagon").foregroundStyle(SoleilTheme.danger)
                }
            }
            if let jobs = BackgroundJobsModel.current {
                HostJobsSection(model: jobs, alias: record.alias)
            }
        }
        .formStyle(.grouped)
        .sheet(isPresented: $showsKeySetup) { SSHHostKeySheet(model: model, alias: record.alias) }
        .task(id: "\(record.alias)|\(connection?.state == .ready)") {
            // Only while logged in: the host page never asks for a password.
            if connection?.state == .ready { BackgroundJobsModel.current?.refresh(record.alias, interactive: false) }
        }
    }

    @ViewBuilder
    private var loginState: some View {
        switch connection?.state ?? .idle {
        case .idle: Text("未登录").foregroundStyle(SoleilTheme.secondaryText)
        case .connecting: ProgressView().controlSize(.small)
        case .ready:
            HStack {
                Text("已登录").foregroundStyle(SoleilTheme.reachabilityOnline)
                Button("断开") { connection?.stop() }.controlSize(.small)
            }
        case .needsPassword: Text("等待密码").foregroundStyle(SoleilTheme.warning)
        case .failed(let title, let detail): Text(title).foregroundStyle(SoleilTheme.danger).help(detail)
        }
    }

    private func diagnose() {
        diagnosing = true
        let hops = SSHHostDiagnosis.hops(for: record)
        Task {
            await SSHHostDiagnosis.run(hops: hops) { steps = $0 }
            diagnosing = false
        }
    }
}

struct SSHDiagnosisRow: View {
    let step: SSHHostDiagnosis.Step
    let isTarget: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            icon.frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(isTarget ? step.name : "跳板机 \(step.name)")
                if case .failed(let title, let detail) = step.outcome {
                    Text(title).foregroundStyle(SoleilTheme.danger)
                    Text(detail).font(.caption).foregroundStyle(SoleilTheme.secondaryText).textSelection(.enabled)
                }
            }
            Spacer()
            if case .ok(let ms) = step.outcome {
                Text("\(ms) ms").font(.caption.monospacedDigit()).foregroundStyle(SoleilTheme.secondaryText)
            }
        }
    }

    @ViewBuilder
    private var icon: some View {
        switch step.outcome {
        case .waiting: Image(systemName: "circle").foregroundStyle(SoleilTheme.secondaryText)
        case .running: ProgressView().controlSize(.mini)
        case .ok: Image(systemName: "checkmark.circle.fill").foregroundStyle(SoleilTheme.reachabilityOnline)
        case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(SoleilTheme.danger)
        case .skipped: Image(systemName: "minus.circle").foregroundStyle(SoleilTheme.secondaryText)
        }
    }
}

// MARK: Editor

enum SSHHostEditorRequest: Identifiable {
    case new
    case edit(String)
    case duplicate(String)

    var id: String {
        switch self {
        case .new: return "new"
        case .edit(let alias): return "edit-" + alias
        case .duplicate(let alias): return "dup-" + alias
        }
    }
}

struct SSHHostEditorSheet: View {
    let model: SSHToolModel
    let request: SSHHostEditorRequest
    let saved: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var entry = SSHConfigEntry(alias: "")
    @State private var meta = SSHHostMeta()
    @State private var startup: [StartupCommand] = []
    @State private var portText = ""
    @State private var loaded = false
    @State private var tab = Tab.connection
    @State private var refused = 0
    @State private var localKeys: [SSHKeys.Key] = []
    @State private var showsKeySetup = false

    enum Tab: Hashable { case connection, terminal, note }

    private var original: String? {
        if case .edit(let alias) = request { return alias }
        return nil
    }

    /// Host blocks from an Include file or a multi-name block stay as they are; Soleil's own settings still save.
    private var configEditable: Bool {
        guard let original else { return true }
        return model.record(original)?.isEditable ?? true
    }

    private var issues: [String] {
        guard configEditable else { return [] }
        var draft = entry
        draft.port = Int(portText)
        var issues = draft.validationIssues()
        if !portText.isEmpty && Int(portText) == nil { issues.append("端口应在 1–65535 之间") }
        return issues
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("", selection: $tab) {
                Text("连接").tag(Tab.connection)
                Text("终端").tag(Tab.terminal)
                Text("备注").tag(Tab.note)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .fixedSize()
            .padding(.top, 14)
            Group {
                switch tab {
                case .connection: connectionForm
                case .terminal: terminalForm
                case .note: noteForm
                }
            }
            .formStyle(.grouped)
            .id(tab)
            .transition(.opacity)
            .animation(.easeOut(duration: 0.12), value: tab)
            Divider()
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("保存") { save() }
                    .keyboardShortcut(.defaultAction)
            }
            .padding(12)
            .shake(refused)
        }
        .frame(width: 520, height: 560)
        .onAppear(perform: load)
        .task { localKeys = await SSHKeys.list() }
        .sheet(isPresented: $showsKeySetup, onDismiss: reloadAfterKeySetup) {
            if let original { SSHHostKeySheet(model: model, alias: original) }
        }
    }

    private var connectionForm: some View {
        Form {
            Section {
                TextField("名称（Host）", text: $entry.alias, prompt: Text("例如 arch"))
                TextField("地址（HostName）", text: $entry.hostName, prompt: Text("IP 或域名"))
                TextField("用户名", text: $entry.user, prompt: Text("留空用本机用户名"))
                TextField("端口", text: $portText, prompt: Text("22"))
                LabeledContent("私钥") {
                    HStack(spacing: 6) {
                        TextField("私钥", text: $entry.identityFile, prompt: Text("留空用默认密钥和 ssh-agent"))
                            .labelsHidden()
                        Menu {
                            Button("默认密钥和 ssh-agent") { entry.identityFile = "" }
                            if !localKeys.isEmpty { Divider() }
                            ForEach(localKeys.filter(\.hasPrivateKey)) { key in
                                Button("\(key.name) · \(key.type)") { entry.identityFile = "~/.ssh/" + key.name }
                            }
                        } label: {
                            Image(systemName: "key")
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .fixedSize()
                        .help("选择 ~/.ssh 里的密钥")
                    }
                }
                TextField("跳板机", text: $entry.proxyJump, prompt: Text("别名或 用户@主机:端口，多级用逗号"))
            }
            .disabled(!configEditable)
            Section {
                TextField("分组", text: $meta.group, prompt: Text("不分组"))
                LabeledContent {
                    AvatarColorPicker(selection: $meta.avatarColor, automatic: .automatic(forName: entry.alias))
                } label: {
                    HStack(spacing: 8) {
                        MachineAvatar(host: entry.alias, color: meta.avatarColor, size: SoleilTheme.tableAvatarSize)
                        Text("颜色")
                    }
                }
                Toggle("密码登录", isOn: $meta.passwordLogin)
                if let original, model.record(original) != nil {
                    LabeledContent("免密登录") {
                        Button("配置…") { showsKeySetup = true }
                            .help("把公钥加到这台主机，以后登录不需要密码")
                    }
                }
                Picker("远程桌面设备", selection: $meta.linkedDevice) {
                    Text("自动匹配").tag(UUID?.none)
                    ForEach(model.library.profiles) { profile in
                        Text(profile.name).tag(UUID?.some(profile.id))
                    }
                }
                Toggle("分享给 Agent", isOn: $meta.agentShare)
                if let original, let record = model.record(original), model.hasSavedPassword(record) {
                    LabeledContent("已保存的密码") {
                        Button("删除") { model.removePassword(original) }
                    }
                }
            }
            // An empty name is reported only after 保存 was pressed, not while the form is new.
            let shown = refused > 0 ? issues : issues.filter { $0 != "名称不能为空" }
            if !shown.isEmpty && (!entry.alias.isEmpty || refused > 0) {
                Section {
                    ForEach(shown, id: \.self) { Label($0, systemImage: "exclamationmark.triangle") }
                }
                .foregroundStyle(SoleilTheme.warning)
            }
        }
    }

    private var terminalForm: some View {
        Form {
            Section("登录后执行") {
                StartupCommandsEditor(commands: $startup)
            }
            Section {
                Toggle("用 tmux 保持会话", isOn: $meta.useTmux)
                if meta.useTmux {
                    TextField("tmux 会话名", text: $meta.tmuxSession, prompt: Text("soleil"))
                }
                Toggle("sudo、su 时自动输入保存的密码", isOn: $meta.autoSudoPassword)
                    .disabled(!meta.passwordLogin)
                Toggle("把输出记录到本机文件", isOn: $meta.logOutput)
            }
        }
    }

    private var noteForm: some View {
        Form {
            Section {
                TextEditor(text: $meta.note)
                    .frame(minHeight: 260)
            }
        }
    }

    /// 配置免密登录 may have changed the key and the password login; the draft takes them over.
    private func reloadAfterKeySetup() {
        guard let original, case .done = model.keySetups[original], let record = model.record(original) else { return }
        entry.identityFile = record.entry.identityFile
        meta.passwordLogin = model.meta(original).passwordLogin
    }

    private func load() {
        guard !loaded else { return }
        loaded = true
        switch request {
        case .new:
            break
        case .edit(let alias):
            entry = model.record(alias)?.entry ?? SSHConfigEntry(alias: alias)
            meta = model.meta(alias)
        case .duplicate(let alias):
            if let record = model.record(alias) {
                entry = record.entry
                if !record.isEditable {
                    entry.hostName = record.resolvedHost
                    entry.user = record.resolvedUser
                    entry.port = record.resolvedPort
                    entry.proxyJump = record.resolvedJump
                }
            }
            entry.alias = model.copyName(for: alias)
            meta = model.meta(alias)
            meta.linkedDevice = nil
            meta.agentShare = false
        }
        startup = meta.startupList
        portText = entry.port.map(String.init) ?? ""
    }

    private func save() {
        guard issues.isEmpty, !entry.alias.trimmingCharacters(in: .whitespaces).isEmpty else {
            withAnimation(SoleilMotion.spring) { tab = .connection }
            refused += 1
            return
        }
        var draft = entry
        draft.alias = draft.alias.trimmingCharacters(in: .whitespaces)
        draft.port = Int(portText)
        var meta = meta
        meta.startupList = startup
        let wasShared = original.map { model.meta($0).agentShare } ?? false
        let wantsShared = meta.agentShare
        meta.agentShare = wasShared
        if configEditable {
            guard model.save(draft, original: original, meta: meta) else {
                refused += 1
                return
            }
        } else if let original {
            draft.alias = original
            model.updateMeta(original) { $0 = meta }
        }
        // A renamed host: approvals and running Agent work under the old name end.
        if let original, original != draft.alias, wasShared { SSHAgentController.current?.stopAgents(original) }
        if wantsShared != wasShared {
            if let agent = SSHAgentController.current { agent.setShared(draft.alias, wantsShared) }
            else { model.updateMeta(draft.alias) { $0.agentShare = wantsShared } }
        }
        saved(draft.alias)
        dismiss()
    }
}

/// 登录后执行, one command per row: on/off, order (buttons or drag), delete, add.
struct StartupCommandsEditor: View {
    @Binding var commands: [StartupCommand]
    @FocusState private var focused: UUID?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if commands.isEmpty {
                Text("没有登录后执行的指令")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            ForEach(Array(commands.enumerated()), id: \.element.id) { index, command in
                row(index, command)
                    .transition(.asymmetric(insertion: .move(edge: .top).combined(with: .opacity), removal: .opacity))
            }
            Button {
                let added = StartupCommand(text: "")
                withAnimation(SoleilMotion.spring) { commands.append(added) }
                focused = added.id
            } label: {
                Label("添加指令", systemImage: "plus")
            }
            .controlSize(.small)
            .disabled(commands.count >= 20)
        }
    }

    private func row(_ index: Int, _ command: StartupCommand) -> some View {
        let binding = Binding(get: { commands.first { $0.id == command.id } ?? command },
                              set: { value in
                                  if let i = commands.firstIndex(where: { $0.id == command.id }) { commands[i] = value }
                              })
        return HStack(spacing: 6) {
            Image(systemName: "line.3.horizontal")
                .foregroundStyle(SoleilTheme.secondaryText)
                .draggable(command.id.uuidString)
                .help("拖动调整顺序")
            Toggle("", isOn: binding.enabled)
                .labelsHidden()
                .toggleStyle(.checkbox)
                .help(command.enabled ? "停用这条指令" : "启用这条指令")
            Text("\(index + 1)")
                .font(.caption.monospacedDigit())
                .foregroundStyle(SoleilTheme.secondaryText)
                .frame(width: 16, alignment: .trailing)
            TextField("", text: binding.text, prompt: Text(index == 0 ? "例如 sudo -i" : "例如 cd /data"))
                .font(.system(.body, design: .monospaced))
                .textFieldStyle(.roundedBorder)
                .focused($focused, equals: command.id)
                .opacity(command.enabled ? 1 : 0.45)
            Button { move(command.id, by: -1) } label: { Image(systemName: "chevron.up") }
                .disabled(index == 0)
                .help("上移")
            Button { move(command.id, by: 1) } label: { Image(systemName: "chevron.down") }
                .disabled(index == commands.count - 1)
                .help("下移")
            Button { withAnimation(SoleilMotion.spring) { commands.removeAll { $0.id == command.id } } } label: {
                Image(systemName: "minus.circle")
            }
            .help("删除")
        }
        .buttonStyle(.borderless)
        .dropDestination(for: String.self) { ids, _ in
            guard let text = ids.first, let id = UUID(uuidString: text), id != command.id,
                  let source = commands.firstIndex(where: { $0.id == id }),
                  let destination = commands.firstIndex(where: { $0.id == command.id }) else { return false }
            withAnimation(SoleilMotion.spring) {
                commands.move(fromOffsets: IndexSet(integer: source),
                              toOffset: source < destination ? destination + 1 : destination)
            }
            return true
        }
    }

    private func move(_ id: UUID, by offset: Int) {
        guard let index = commands.firstIndex(where: { $0.id == id }) else { return }
        let target = index + offset
        guard commands.indices.contains(target) else { return }
        withAnimation(SoleilMotion.spring) { commands.swapAt(index, target) }
    }
}

// MARK: Password

/// Asks for an SSH host's password in a dialog (secure field, optional Keychain).
@MainActor
enum SSHPasswordPrompt {
    /// The last choice of "登录后配置免密登录".
    static let keySetupDefaultsKey = "sshKeySetupAfterPasswordLogin"

    static func ask(alias: String, message: String?,
                    offersKeySetup: Bool = true) -> (password: String, remember: Bool, setUpKey: Bool)? {
        let alert = NSAlert()
        alert.messageText = "登录 \(alias)"
        alert.informativeText = message ?? "输入 \(alias) 的 SSH 密码。"
        alert.addButton(withTitle: "登录")
        alert.addButton(withTitle: "取消")
        let rows: CGFloat = offersKeySetup ? 2 : 1
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 26 * rows, width: 260, height: 24))
        let remember = NSButton(checkboxWithTitle: "在钥匙串中记住密码", target: nil, action: nil)
        remember.state = .on
        remember.frame = NSRect(x: 0, y: 26 * (rows - 1), width: 260, height: 20)
        let keySetup = NSButton(checkboxWithTitle: "登录后配置免密登录", target: nil, action: nil)
        keySetup.state = UserDefaults.standard.bool(forKey: keySetupDefaultsKey) ? .on : .off
        keySetup.frame = NSRect(x: 0, y: 0, width: 260, height: 20)
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 260, height: 26 * rows + 26))
        container.addSubview(field)
        container.addSubview(remember)
        if offersKeySetup { container.addSubview(keySetup) }
        alert.accessoryView = container
        alert.window.initialFirstResponder = field
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn, !field.stringValue.isEmpty else { return nil }
        let setUpKey = offersKeySetup && keySetup.state == .on
        if offersKeySetup { UserDefaults.standard.set(setUpKey, forKey: keySetupDefaultsKey) }
        return (field.stringValue, remember.state == .on, setUpKey)
    }
}
