import AppKit
import SoleilCore
import SwiftUI

// MARK: - 配置免密登录

enum SSHKeySetupState: Equatable {
    case running(String)
    case done(String)
    case failed(String)

    var isRunning: Bool {
        if case .running = self { return true }
        return false
    }
}

/// Which key 配置免密登录 installs.
enum SSHKeyChoice: Hashable {
    /// `id_ed25519` when it opens without a passphrase, else Soleil's own key (made when missing).
    case automatic
    case existing(String)
    /// A new Ed25519 key with this file name in `~/.ssh`.
    case new(String)
}

extension SSHToolModel {
    /// Logs in (asking for the password if needed), appends the public key to the server's
    /// `authorized_keys` once (Windows: `administrators_authorized_keys` for administrators),
    /// checks a login with only that key, then points the host at it.
    func setUpKeyLogin(_ alias: String, using choice: SSHKeyChoice = .automatic) async {
        guard keySetups[alias]?.isRunning != true, let record = record(alias) else { return }
        keySetups[alias] = .running("正在准备密钥…")
        do {
            let key: SSHKeySetup.Key
            switch choice {
            case .automatic:
                key = try await SSHKeySetup.chooseKey()
            case .existing(let path):
                key = try await SSHKeySetup.usableKey(at: path)
            case .new(let name):
                let path = try await SSHKeys.generate(name: name, type: .ed25519, comment: SSHKeyGenerateSheet.defaultComment)
                key = try await SSHKeySetup.usableKey(at: path)
            }
            keySetups[alias] = .running("正在登录 \(alias)…")
            let connection = connection(alias)
            _ = try await connection.controlSocket()
            keySetups[alias] = .running("正在把公钥写入服务器…")
            let probe = try await connection.run(RemoteSystemProbe.posix, timeout: .seconds(15))
            var isWindows = false
            if RemoteSystemProbe.system(fromPosix: probe) == nil {
                isWindows = RemoteSystemProbe.isWindows(try await connection.run(RemoteSystemProbe.windows, timeout: .seconds(20)))
            }
            let output = try await connection.run(isWindows ? SSHKeySetup.windowsInstallScript : SSHKeySetup.installScript,
                                                  input: Data((key.publicKey + "\n").utf8), timeout: .seconds(30))
            if case .failed(let detail) = SSHKeySetup.installOutcome(output) {
                finishKeySetup(alias, .failed(detail), key: key)
                return
            }
            keySetups[alias] = .running("正在用密钥验证登录…")
            let check = try await RemoteCommandRunner.run(
                arguments: SSHKeySetup.verifyArguments(for: SSHTunnelOptions(host: alias), keyPath: key.path,
                                                       remoteCommand: "exit 0"),
                timeout: .seconds(25))
            guard check.succeeded else {
                finishKeySetup(alias, .failed("公钥已写入，但只用这把密钥没能登录（服务器可能不接受密钥登录）。"), key: key)
                return
            }
            finishKeySetup(alias, .done(pointHost(record, at: key)), key: key)
        } catch let error as SSHKeySetup.SetupError {
            finishKeySetup(alias, .failed(error.message), key: nil)
        } catch let error as SSHKeys.KeyError {
            finishKeySetup(alias, .failed(error.message), key: nil)
        } catch is CancellationError {
            keySetups[alias] = nil
        } catch let error as SSHHostConnection.LoginError {
            finishKeySetup(alias, .failed(error.title + "：" + error.detail), key: nil)
        } catch let error as RemoteCommandError {
            finishKeySetup(alias, .failed(error.message), key: nil)
        } catch {
            finishKeySetup(alias, .failed(error.localizedDescription), key: nil)
        }
    }

    /// The password dialog's "登录后配置免密登录": runs once the login is up and reports in an alert.
    func setUpKeyLoginAfterPasswordLogin(_ alias: String) {
        Task {
            await setUpKeyLogin(alias)
            switch keySetups[alias] {
            case .done(let text): alert = "\(alias)：\(text)"
            case .failed(let text): alert = "\(alias) 的免密登录没有配置成功：\(text)"
            default: break
            }
        }
    }

    /// Key login from now on: `IdentityFile` when ssh would not try this key by itself.
    private func pointHost(_ record: SSHHostRecord, at key: SSHKeySetup.Key) -> String {
        let name = URL(fileURLWithPath: key.path).lastPathComponent
        let current = record.entry.identityFile.trimmingCharacters(in: .whitespaces)
        let sshTries = current.isEmpty
            ? SSHKeys.defaultNames.contains(name)
            : SSHKeys.resolvedPath(of: current) == URL(fileURLWithPath: key.path).standardizedFileURL.path
        var meta = meta(record.alias)
        meta.passwordLogin = false
        if sshTries {
            setMeta(meta, for: record.alias)
            return "已配置免密登录"
        }
        guard record.isEditable else {
            setMeta(meta, for: record.alias)
            return "公钥已装好。这台主机写在 Include 文件里，请把它的 IdentityFile 设为 ~/.ssh/\(name)"
        }
        var entry = record.entry
        entry.identityFile = "~/.ssh/" + name
        return save(entry, original: record.alias, meta: meta) ? "已配置免密登录，私钥改为 ~/.ssh/\(name)" : "公钥已装好，但没能写入 ~/.ssh/config"
    }

    private func finishKeySetup(_ alias: String, _ state: SSHKeySetupState, key: SSHKeySetup.Key?) {
        keySetups[alias] = state
        let ok = if case .done = state { true } else { false }
        var detail = key.map { URL(fileURLWithPath: $0.path).lastPathComponent + " " + $0.fingerprint } ?? ""
        if case .failed(let reason) = state { detail = detail.isEmpty ? reason : detail + "：" + reason }
        ActivityRecorder.shared.record(.hosts, host: alias, "配置免密登录", detail: detail, ok: ok)
    }
}

/// Opens `SSHHostKeySheet` for a host.
struct SSHKeySheetRequest: Identifiable {
    let alias: String
    var id: String { alias }
}

/// The sheet for one host: pick a key, then install it and check the key login.
struct SSHHostKeySheet: View {
    let model: SSHToolModel
    let alias: String
    var preferredKeyPath: String?
    @Environment(\.dismiss) private var dismiss
    @State private var keys: [SSHKeys.Key] = []
    @State private var loaded = false
    @State private var choice: SSHKeyChoice?

    private var state: SSHKeySetupState? { model.keySetups[alias] }
    private var running: Bool { state?.isRunning == true }
    private var usable: [SSHKeys.Key] { keys.filter(\.isUsableForLogin) }

    /// A name for a new key when none fits: the default one if it is free.
    private var newKeyName: String? {
        let names = Set(keys.map(\.name))
        if !names.contains("id_ed25519") { return "id_ed25519" }
        if !names.contains("soleil_ed25519") { return "soleil_ed25519" }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 12) {
                Image(systemName: "key.horizontal.fill")
                    .font(.title3)
                    .foregroundStyle(SoleilTheme.iconForeground)
                    .frame(width: SoleilTheme.iconSize, height: SoleilTheme.iconSize)
                    .background(SoleilTheme.iconBackground, in: RoundedRectangle(cornerRadius: SoleilTheme.iconCornerRadius,
                                                                               style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("配置免密登录").font(.title3.weight(.semibold))
                    Text(model.record(alias)?.summary ?? alias)
                        .font(.system(.callout, design: .monospaced))
                        .foregroundStyle(SoleilTheme.secondaryText)
                }
            }
            LabeledContent("密钥") {
                if loaded {
                    Picker("密钥", selection: $choice) {
                        ForEach(usable) { key in
                            Text("\(key.name) · \(key.type)").tag(SSHKeyChoice?.some(.existing(key.path)))
                        }
                        if let newKeyName {
                            if !usable.isEmpty { Divider() }
                            Text("新建 \(newKeyName)").tag(SSHKeyChoice?.some(.new(newKeyName)))
                        }
                    }
                    .labelsHidden()
                    .disabled(running)
                } else {
                    ProgressView().controlSize(.small)
                }
            }
            status
                .frame(maxWidth: .infinity, minHeight: 22, alignment: .leading)
                .animation(SoleilMotion.spring, value: state)
            HStack {
                Spacer()
                Button(isDone ? "完成" : "取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                if !isDone {
                    Button(stateIsFailure ? "再试一次" : "开始") { start() }
                        .keyboardShortcut(.defaultAction)
                        .disabled(running || choice == nil)
                }
            }
        }
        .padding(22)
        .frame(width: 460)
        .task { await load() }
    }

    private var isDone: Bool {
        if case .done = state { return true }
        return false
    }

    private var stateIsFailure: Bool {
        if case .failed = state { return true }
        return false
    }

    @ViewBuilder
    private var status: some View {
        switch state {
        case .running(let text):
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(text).foregroundStyle(SoleilTheme.secondaryText)
            }
            .transition(.opacity)
        case .done(let text):
            HStack(spacing: 8) {
                ConnectedMark(playsIntro: true, settlesToCheck: true)
                Text(text)
            }
            .transition(.scale(scale: 0.95).combined(with: .opacity))
        case .failed(let text):
            Label(text, systemImage: "xmark.octagon.fill")
                .foregroundStyle(SoleilTheme.danger)
                .textSelection(.enabled)
                .transition(.opacity)
        case nil:
            EmptyView()
        }
    }

    private func load() async {
        if !running { model.keySetups[alias] = nil }
        keys = await SSHKeys.list()
        let record = model.record(alias)
        let current = record.map { $0.entry.identityFile.trimmingCharacters(in: .whitespaces) } ?? ""
        let preferred = preferredKeyPath
            ?? (current.isEmpty ? nil : SSHKeys.resolvedPath(of: current))
        if let preferred, let key = usable.first(where: { $0.path == preferred }) {
            choice = .existing(key.path)
        } else if let key = usable.first(where: { $0.name == "id_ed25519" }) ?? usable.first {
            choice = .existing(key.path)
        } else {
            choice = newKeyName.map { .new($0) }
        }
        loaded = true
    }

    private func start() {
        guard let choice else { return }
        Task { await model.setUpKeyLogin(alias, using: choice) }
    }
}

// MARK: - 密钥 page

/// SSH › 密钥: the key pairs in `~/.ssh`, what uses them, and the keys loaded in ssh-agent.
struct SSHKeysPage: View {
    let model: SSHToolModel
    @State private var keys: [SSHKeys.Key] = []
    @State private var agent: SSHKeys.AgentState?
    @State private var loaded = false
    @State private var generating = false
    @State private var installing: KeyInstallRequest?
    @State private var copiedKey: String?
    @State private var keyPage = 0

    struct KeyInstallRequest: Identifiable {
        let alias: String
        let keyPath: String
        var id: String { alias + "\n" + keyPath }
    }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.keys.title, count: loaded && !keys.isEmpty ? "\(keys.count) 个" : nil) {
                Button { Task { await reload() } } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.card(.quiet))
                    .help("刷新")
                Button { generating = true } label: { Label("生成新密钥", systemImage: "plus") }
                    .buttonStyle(.headerPrimary)
                    .help("生成新密钥")
            }
            content
                .frame(maxHeight: .infinity)
        }
        .navigationTitle(MainPage.keys.title)
        .task { await reload() }
        .sheet(item: $installing) { request in
            SSHHostKeySheet(model: model, alias: request.alias, preferredKeyPath: request.keyPath)
        }
        .sheet(isPresented: $generating) {
            SSHKeyGenerateSheet { Task { await reload() } }
        }
    }

    @ViewBuilder
    private var content: some View {
        Group {
            if loaded && keys.isEmpty {
                ContentUnavailableView {
                    Label("还没有密钥", systemImage: MainPage.keys.symbol)
                } actions: {
                    Button("生成新密钥…") { generating = true }
                        .buttonStyle(.headerPrimary)
                }
            } else {
                let paging = Paging(total: keys.count, size: Paging.listSize, requested: keyPage)
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        KeysSection(title: "~/.ssh") {
                            ForEach(Array(keys.page(paging).enumerated()), id: \.element.id) { index, key in
                                if index > 0 { KeysDivider() }
                                SSHKeyRow(key: key, hosts: SSHKeys.hosts(using: key, among: model.records),
                                          records: model.records, copied: copiedKey == key.id,
                                          copy: { copyPublicKey(key) },
                                          install: { alias in installing = KeyInstallRequest(alias: alias, keyPath: key.path) })
                                    .modifier(StaggeredEntrance(page: "keys", index: index))
                            }
                        }
                        PageBar(page: $keyPage, paging: paging)
                        KeysSection(title: "SSH Agent") { agentRows }
                    }
                    .padding(SoleilTheme.gridPadding)
                    .padding(.top, -6)
                }
            }
        }
    }

    @ViewBuilder
    private var agentRows: some View {
        switch agent {
        case nil:
            ProgressView().controlSize(.small).padding(12)
        case .notRunning:
            Text("SSH Agent 没有运行").foregroundStyle(SoleilTheme.secondaryText).padding(12)
        case .keys(let loadedKeys) where loadedKeys.isEmpty:
            Text("没有加载密钥").foregroundStyle(SoleilTheme.secondaryText).padding(12)
        case .keys(let loadedKeys):
            ForEach(Array(loadedKeys.enumerated()), id: \.element.id) { index, key in
                if index > 0 { KeysDivider() }
                HStack(spacing: 10) {
                    Image(systemName: "key.radiowaves.forward").foregroundStyle(SoleilTheme.secondaryText).frame(width: 20)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(key.comment.isEmpty ? key.type : key.comment)
                        Text(key.fingerprint)
                            .font(SoleilTheme.monospaced)
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .textSelection(.enabled)
                    }
                    Spacer()
                    if !key.type.isEmpty { CapabilityTag(title: key.type, symbol: "key") }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
            }
        }
    }

    private func reload() async {
        async let list = SSHKeys.list()
        async let agentState = SSHKeys.agentKeys()
        let (newKeys, newAgent) = await (list, agentState)
        withAnimation(SoleilMotion.spring) {
            keys = newKeys
            agent = newAgent
            loaded = true
        }
    }

    private func copyPublicKey(_ key: SSHKeys.Key) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(key.publicKey, forType: .string)
        withAnimation(SoleilMotion.spring) { copiedKey = key.id }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.4))
            if copiedKey == key.id { withAnimation(SoleilMotion.quick) { copiedKey = nil } }
        }
    }
}

struct SSHKeyRow: View {
    let key: SSHKeys.Key
    let hosts: [String]
    let records: [SSHHostRecord]
    let copied: Bool
    let copy: () -> Void
    let install: (String) -> Void
    @State private var isHovering = false

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: key.hasPrivateKey ? "key.horizontal.fill" : "key.horizontal")
                .foregroundStyle(SoleilTheme.iconForeground)
                .frame(width: 34, height: 34)
                .background(SoleilTheme.iconBackground, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(key.name).font(.headline)
                    CapabilityTag(title: key.bits.map { "\(key.type) \($0)" } ?? key.type, symbol: "lock")
                    if key.needsPassphrase == true { CapabilityTag(title: "需要口令", symbol: "lock.fill") }
                    if !key.hasPrivateKey { CapabilityTag(title: "只有公钥", symbol: "doc") }
                    if !hosts.isEmpty {
                        CapabilityTag(title: "用于 \(hosts.count) 台主机", symbol: "server.rack")
                            .help(hosts.joined(separator: "、"))
                    }
                }
                Text(key.fingerprint)
                    .font(SoleilTheme.monospaced)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .textSelection(.enabled)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if !key.comment.isEmpty {
                    Text(key.comment).font(SoleilTheme.cardDetail).foregroundStyle(SoleilTheme.secondaryText).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            Button(action: copy) {
                Label(copied ? "已复制" : "复制公钥", systemImage: copied ? "checkmark" : "doc.on.doc")
                    .contentTransition(.symbolEffect(.replace))
            }
            Menu {
                ForEach(records) { record in
                    Button(record.alias) { install(record.alias) }
                }
            } label: {
                Label("安装到主机", systemImage: "square.and.arrow.up")
            }
            .menuStyle(.button)
            .fixedSize()
            .disabled(!key.isUsableForLogin || records.isEmpty)
            .help(key.isUsableForLogin ? "把公钥加到主机的 authorized_keys，并改用这把密钥登录" : "只能安装没有口令的私钥")
            Menu {
                Button("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: key.path)]) }
                Button("复制指纹") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(key.fingerprint, forType: .string)
                }
            } label: {
                Image(systemName: "ellipsis")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .controlSize(.small)
        .background(Color.primary.opacity(isHovering ? 0.035 : 0))
        .contentShape(Rectangle())
        .onHover { hovering in withAnimation(SoleilMotion.hover) { isHovering = hovering } }
    }
}

/// A titled group of rows on one surface, as on 操作记录 and 笔记本.
private struct KeysSection<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(SoleilTheme.secondaryText)
            VStack(alignment: .leading, spacing: 0) { content }
                .frame(maxWidth: .infinity, alignment: .leading)
                .modifier(SurfaceContainer())
        }
    }
}

private struct KeysDivider: View {
    var body: some View {
        Rectangle().fill(SoleilTheme.hairlineDivider).frame(height: 1).padding(.leading, 52)
    }
}

/// 生成新密钥: type, file name in `~/.ssh`, comment. No passphrase (see `SSHKeys.generate`).
struct SSHKeyGenerateSheet: View {
    let generated: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var type = SSHKeys.KeyType.ed25519
    @State private var name = SSHKeys.suggestedFileName(for: .ed25519)
    @State private var comment = SSHKeyGenerateSheet.defaultComment
    @State private var running = false
    @State private var error: String?
    @State private var refused = 0

    static var defaultComment: String {
        let host = ProcessInfo.processInfo.hostName.split(separator: ".").first.map(String.init) ?? "mac"
        return NSUserName() + "@" + host
    }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Picker("类型", selection: $type) {
                    ForEach(SSHKeys.KeyType.allCases) { Text($0.title).tag($0) }
                }
                LabeledContent("文件名") {
                    HStack(spacing: 1) {
                        Text("~/.ssh/")
                            .font(.system(.body, design: .monospaced))
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .fixedSize()
                        TextField("文件名", text: $name)
                            .labelsHidden()
                            .font(.system(.body, design: .monospaced))
                            .multilineTextAlignment(.leading)
                            .frame(width: 170)
                    }
                }
                TextField("备注", text: $comment)
                if let error {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(SoleilTheme.warning)
                }
            }
            .formStyle(.grouped)
            Divider()
            HStack {
                if running { ProgressView().controlSize(.small) }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("生成") { generate() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(running)
            }
            .padding(12)
            .shake(refused)
        }
        .frame(width: 440, height: 236)
        .onChange(of: type) { old, new in
            if name == SSHKeys.suggestedFileName(for: old) || name.isEmpty { name = SSHKeys.suggestedFileName(for: new) }
        }
    }

    private func generate() {
        running = true
        error = nil
        let name = name.trimmingCharacters(in: .whitespaces)
        Task {
            do {
                try await SSHKeys.generate(name: name, type: type, comment: comment)
                generated()
                dismiss()
            } catch let failure as SSHKeys.KeyError {
                error = failure.message
                refused += 1
            } catch {
                self.error = error.localizedDescription
                refused += 1
            }
            running = false
        }
    }
}
