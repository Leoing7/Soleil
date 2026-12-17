import AppKit
import Foundation
import SoleilCore
import Observation

/// The main window's sidebar pages: the two device lists, then the SSH tools.
enum MainPage: String, CaseIterable, Identifiable, Hashable {
    case devices, sshHosts, tunnels, monitor, containers, notebook, keys, activity

    var id: String { rawValue }

    static let settingsKey = "mainPage"
    static let tools: [MainPage] = [.tunnels, .monitor, .containers, .notebook, .keys, .activity]

    var title: String {
        switch self {
        case .devices: return "远程桌面"
        case .sshHosts: return "SSH 主机"
        case .tunnels: return "隧道"
        case .monitor: return "监控"
        case .containers: return "容器"
        case .notebook: return "笔记本"
        case .keys: return "密钥"
        case .activity: return "操作记录"
        }
    }

    var symbol: String {
        switch self {
        case .devices: return "display"
        case .sshHosts: return "server.rack"
        case .tunnels: return "point.3.connected.trianglepath.dotted"
        case .monitor: return "gauge.with.dots.needle.33percent"
        case .containers: return "shippingbox"
        case .notebook: return "book.closed"
        case .keys: return "key"
        case .activity: return "list.bullet.rectangle"
        }
    }
}

/// The SSH tool: hosts from `~/.ssh/config` (Soleil edits only single-alias `Host` blocks and backs the
/// file up first), Soleil's own extras per alias in `ssh-hosts.json`, and one shared login per host.
@Observable
@MainActor
final class SSHToolModel {
    private(set) var records: [SSHHostRecord] = []
    private(set) var metas: [String: SSHHostMeta] = [:]
    private(set) var loadError: String?
    /// Open SSH file windows per alias (活动会话).
    var openFileWindows: [String: [SSHFileWindowKey]] = [:]
    /// Keychain bindings of saved host passwords, by alias (read in the background).
    private(set) var savedBindings: [String: String] = [:]
    /// "在钥匙串中记住密码" in the password dialog.
    var rememberPassword = true
    /// A message for an alert (save failures and the like).
    var alert: String?
    /// Remote paths a file window should show once it is logged in, by alias.
    var pendingFilePaths: [String: String] = [:]
    /// The last config backup made, shown after a save.
    private(set) var lastBackup: URL?
    /// 配置免密登录 per alias, while it runs and its result after.
    var keySetups: [String: SSHKeySetupState] = [:]
    /// Aliases whose password dialog asked for key login once the login succeeds.
    var keySetupAfterLogin: Set<String> = []

    let library: DeviceListViewModel
    let secretStore: any SecretStore
    private let configFile: SSHConfigFile
    private let metaStore: SSHToolStore<[String: SSHHostMeta]>
    private var connections: [String: SSHHostConnection] = [:]
    /// Things that need to know when a host's login ends (tunnels, monitors).
    var onLoginEnded: [(String) -> Void] = []

    init(library: DeviceListViewModel, secretStore: any SecretStore,
         configFile: SSHConfigFile = SSHConfigFile(),
         metaStore: SSHToolStore<[String: SSHHostMeta]> = SSHToolStore(name: "ssh-hosts.json")) {
        self.library = library
        self.secretStore = secretStore
        self.configFile = configFile
        self.metaStore = metaStore
        metas = metaStore.load() ?? [:]
        reload()
    }

    // MARK: Hosts

    func reload() {
        do {
            let document = try configFile.load()
            records = SSHHostCatalog.load(homeDirectory: configFile.homeDirectory, document: document)
            loadError = nil
            refreshSavedPasswords()
        } catch {
            records = []
            loadError = "读不了 ~/.ssh/config：\(error.localizedDescription)"
        }
    }

    func record(_ alias: String) -> SSHHostRecord? { records.first { $0.alias == alias } }

    func meta(_ alias: String) -> SSHHostMeta { metas[alias] ?? SSHHostMeta() }

    func setMeta(_ meta: SSHHostMeta, for alias: String) {
        metas[alias] = meta
        persistMeta()
    }

    func updateMeta(_ alias: String, _ change: (inout SSHHostMeta) -> Void) {
        var meta = meta(alias)
        change(&meta)
        setMeta(meta, for: alias)
    }

    private func persistMeta() {
        do {
            try metaStore.save(metas)
        } catch {
            alert = "保存主机设置失败：\(error.localizedDescription)"
        }
    }

    /// Group names in use, sorted, "" (未分组) excluded.
    var groups: [String] {
        Set(records.map { meta($0.alias).group }).filter { !$0.isEmpty }.sorted()
    }

    func records(matching search: String, group: String? = nil) -> [SSHHostRecord] {
        let text = search.trimmingCharacters(in: .whitespaces).lowercased()
        return records.filter { record in
            if let group, meta(record.alias).group != group { return false }
            guard !text.isEmpty else { return true }
            let meta = meta(record.alias)
            return [record.alias, record.summary, meta.group, meta.note].contains { $0.lowercased().contains(text) }
        }
    }

    /// Writes the entry to `~/.ssh/config` (backing it up first) and moves Soleil's extras on a rename.
    @discardableResult
    func save(_ entry: SSHConfigEntry, original: String?, meta: SSHHostMeta) -> Bool {
        do {
            var document = try configFile.load()
            try document.upsert(entry, original: original)
            if let backup = try configFile.save(document) { lastBackup = backup }
        } catch {
            alert = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
        if let original, original != entry.alias {
            metas[original] = nil
            connections[original]?.stop()
            connections[original] = nil
            removePassword(original)
        }
        metas[entry.alias] = meta
        persistMeta()
        reload()
        ActivityRecorder.shared.record(.hosts, host: entry.alias, original == nil ? "新建主机" : "修改主机",
                                       detail: original.map { $0 == entry.alias ? "" : "原名 \($0)" } ?? "")
        return true
    }

    func delete(_ alias: String) {
        do {
            var document = try configFile.load()
            try document.remove(alias: alias)
            if let backup = try configFile.save(document) { lastBackup = backup }
        } catch {
            alert = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return
        }
        connections[alias]?.stop()
        connections[alias] = nil
        metas[alias] = nil
        persistMeta()
        removePassword(alias)
        reload()
        ActivityRecorder.shared.record(.hosts, host: alias, "删除主机")
    }

    /// A free alias for a copy: `name-2`, `name-3`…
    func copyName(for alias: String) -> String {
        let taken = Set(records.map(\.alias))
        var number = 2
        while taken.contains("\(alias)-\(number)") { number += 1 }
        return "\(alias)-\(number)"
    }

    // MARK: Logins

    func connection(_ alias: String) -> SSHHostConnection {
        if let existing = connections[alias] { return existing }
        let created = SSHHostConnection(alias: alias, model: self)
        connections[alias] = created
        return created
    }

    func existingConnection(_ alias: String) -> SSHHostConnection? { connections[alias] }

    func loginEnded(_ alias: String) {
        for handler in onLoginEnded { handler(alias) }
    }

    func stopAll() {
        for connection in connections.values { connection.stop() }
    }

    // MARK: Passwords (vault account `ssh-host:<alias>`, bound to `ssh:user@host:port`)

    /// Never touches the Keychain on the main thread (a pending Keychain prompt would freeze the UI):
    /// bindings are read in the background into `savedBindings`.
    func hasSavedPassword(_ record: SSHHostRecord) -> Bool {
        savedBindings[record.alias] == SSHHostCommand.secretBinding(record)
    }

    func refreshSavedPasswords() {
        let store = secretStore
        let aliases = records.map(\.alias)
        Task.detached(priority: .utility) {
            var found: [String: String] = [:]
            for alias in aliases {
                if let binding = try? store.binding(account: SSHHostCommand.secretAccount(alias: alias)) {
                    found[alias] = binding
                }
            }
            await MainActor.run { [found] in self.savedBindings = found }
        }
    }

    func savePassword(_ password: String, for record: SSHHostRecord) {
        guard !password.isEmpty else { return }
        let store = secretStore
        let account = SSHHostCommand.secretAccount(alias: record.alias)
        let binding = SSHHostCommand.secretBinding(record)
        let alias = record.alias
        savedBindings[alias] = binding
        Task.detached(priority: .userInitiated) {
            do {
                try store.write(account: account, password: password, binding: binding, label: "Soleil SSH 主机：\(alias)")
            } catch {
                await MainActor.run {
                    self.savedBindings[alias] = nil
                    self.alert = "没能把密码存进钥匙串：\(error.localizedDescription)"
                }
            }
        }
    }

    func removePassword(_ alias: String) {
        savedBindings[alias] = nil
        let store = secretStore
        let account = SSHHostCommand.secretAccount(alias: alias)
        Task.detached(priority: .utility) { try? store.delete(account: account) }
    }

    // MARK: Remote desktop devices

    /// The device this host belongs to: the one the user linked, else the only device whose SSH server is it.
    func linkedDevice(for record: SSHHostRecord) -> ConnectionProfile? {
        if let id = meta(record.alias).linkedDevice, let profile = library.profile(id: id) { return profile }
        let matches = library.profiles.filter { record.matches($0.tunnel) }
        return matches.count == 1 ? matches[0] : nil
    }

    /// The host of a device's SSH server, if it is one of the hosts.
    func host(for profile: ConnectionProfile) -> SSHHostRecord? {
        if let linked = records.first(where: { meta($0.alias).linkedDevice == profile.id }) { return linked }
        guard profile.tunnel.isConfigured else { return nil }
        let matches = records.filter { $0.matches(profile.tunnel) }
        return matches.count == 1 ? matches[0] : nil
    }
}

// MARK: Files

extension SSHToolModel {
    /// The file browser keys SSH hosts by `SSHHostConnection.gateID`; this is the profile it browses:
    /// no remote desktop, the alias as SSH server (so `~/.ssh/config` applies).
    func fileProfile(id: UUID) -> ConnectionProfile? {
        guard let record = records.first(where: { SSHHostConnection.stableID("ssh-host:" + $0.alias) == id }) else {
            return nil
        }
        var tunnel = record.tunnelOptions(password: meta(record.alias).passwordLogin)
        tunnel.enabled = false
        return ConnectionProfile(id: id, name: record.alias, tunnel: tunnel)
    }

    func fileControlPath(id: UUID) -> String? {
        guard let record = records.first(where: { SSHHostConnection.stableID("ssh-host:" + $0.alias) == id }) else {
            return nil
        }
        return existingConnection(record.alias)?.controlPath
    }

    func fileID(_ alias: String) -> UUID { SSHHostConnection.stableID("ssh-host:" + alias) }

    /// The SSH host behind a file browser id, if it is one.
    func fileAlias(id: UUID) -> String? {
        records.first { SSHHostConnection.stableID("ssh-host:" + $0.alias) == id }?.alias
    }
}
