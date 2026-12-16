import Foundation

public enum ConfigError: LocalizedError, Sendable {
    case invalid, missingHost, missingItem, hostInUse, hostIdentityConflict, pinChanged
    case pairExpired, cannotRead, cannotSave
    public var errorDescription: String? {
        switch self {
        case .invalid: "配置字段无效"
        case .missingHost: "主机不存在"
        case .missingItem: "项目不存在"
        case .hostInUse: "这台主机仍用于跳板、隧道或远程桌面"
        case .hostIdentityConflict: "配对配置与现有主机编号冲突"
        case .pinChanged: "主机密钥已更改，连接已中止。请核实后在主机设置中清除旧指纹。"
        case .pairExpired: "配对确认已过期，请重新扫码"
        case .cannotRead: "无法读取本机配置"
        case .cannotSave: "无法保存本机配置"
        }
    }
}

public struct ConfigSnapshot: Codable, Equatable, Sendable {
    public var hosts: [HostProfile] = []
    public var tunnels: [TunnelProfile] = []
    public var knownHosts: [String: HostKeyPin] = [:]
    public var notebook: [NotebookEntry] = []

    public var devices: [DesktopDevice] = []

    public init() {}

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        hosts = try c.decode([HostProfile].self, forKey: .hosts)
        tunnels = try c.decode([TunnelProfile].self, forKey: .tunnels)
        knownHosts = try c.decode([String: HostKeyPin].self, forKey: .knownHosts)
        notebook = try c.decode([NotebookEntry].self, forKey: .notebook)
        devices = try c.decodeIfPresent([DesktopDevice].self, forKey: .devices) ?? []
    }

    public func device(_ id: String) throws -> DesktopDevice {
        guard let value = devices.first(where: { $0.id == id }) else { throw ConfigError.missingItem }
        return value
    }

    public func host(_ id: String) throws -> HostProfile {
        guard let host = hosts.first(where: { $0.id == id }) else { throw ConfigError.missingHost }
        return host
    }
}

public enum HostCredentials: String, CaseIterable, Sendable {
    case password, privateKey, passphrase
}

public struct ImportCounts: Codable, Equatable, Sendable {
    public var hosts = 0
    public var tunnels = 0
    public var knownHosts = 0
    public var notebook = 0
    public var devices = 0
    public var credentials = 0
}

public actor DeckConfiguration {
    private struct State: Codable {
        var config: ConfigSnapshot = .init()
        var credentials: [String: String] = [:]
    }

    private enum Change {
        case set(Data)
        case delete
    }

    private var state: State
    private let file: URL?
    private let vault: any CredentialVault

    public init(file: URL? = nil, vault: any CredentialVault) throws {
        self.file = file
        self.vault = vault
        do {
            if let file, FileManager.default.fileExists(atPath: file.path) {
                state = try JSONDecoder().decode(State.self, from: Data(contentsOf: file))
            } else { state = State() }
        } catch { throw ConfigError.cannotRead }
    }

    public func snapshot() -> ConfigSnapshot { state.config }

    public func credential(_ key: HostCredentials, for host: String) throws -> String? {
        try read("h:\(host):\(key.rawValue)")
    }

    public func credentialsAvailable(for host: String) -> [String] {
        HostCredentials.allCases.compactMap { state.credentials["h:\(host):\($0.rawValue)"] == nil ? nil : $0.rawValue }
    }

    public func saveHost(_ host: HostProfile, secrets: [HostCredentials: String] = [:]) throws {
        try host.validate()
        var next = state
        let old = next.config.hosts.first { $0.id == host.id }
        let identityChanged = old != nil && (old?.address != host.address || old?.username != host.username)
        upsert(host, in: &next.config.hosts, id: \.id)
        try PairPayload.validateRoutes(hosts: next.config.hosts, tunnels: next.config.tunnels)
        var changes: [String: Change] = identityChanged ? removeCredentials("h:\(host.id):") : [:]
        for (kind, value) in secrets {
            guard value.utf8.count <= 128 * 1024 else { throw ConfigError.invalid }
            changes["h:\(host.id):\(kind.rawValue)"] = value.isEmpty ? .delete : .set(Data(value.utf8))
        }
        try commit(next, changes)
    }

    public func deleteHost(_ id: String) throws {
        let host = try state.config.host(id)
        guard !state.config.hosts.contains(where: { $0.jumpHostId == id }),
              !state.config.devices.contains(where: { $0.route.hostId == id }),
              !state.config.tunnels.contains(where: { $0.hostId == id || ($0.viaHostIds ?? []).contains(id) })
        else { throw ConfigError.hostInUse }
        var next = state
        next.config.hosts.removeAll { $0.id == id }
        if !next.config.hosts.contains(where: { $0.address == host.address }) {
            next.config.knownHosts.removeValue(forKey: host.address)
        }
        try commit(next, removeCredentials("h:\(id):"))
    }

    public func saveDevice(_ device: DesktopDevice, password: String? = nil) throws {
        try device.validate()
        if let via = device.route.hostId { _ = try state.config.host(via) }
        var next = state
        let previous = try? state.config.device(device.id)
        let slot = "d:\(device.id):password"
        var changes: [String: Change] = [:]
        var saved = device
        if let password, !password.isEmpty {
            guard password.utf16.count <= 4096 else { throw ConfigError.invalid }
            changes[slot] = .set(Data(password.utf8))
            saved.savePassword = true
        } else if !device.savePassword || previous?.sameTarget(as: device) != true || state.credentials[slot] == nil {
            changes[slot] = .delete
            saved.savePassword = false
        }
        upsert(saved, in: &next.config.devices, id: \.id)
        guard next.config.devices.count <= 500 else { throw ConfigError.invalid }
        try commit(next, changes)
    }

    public func deleteDevice(_ id: String) throws {
        _ = try state.config.device(id)
        var next = state
        next.config.devices.removeAll { $0.id == id }
        try commit(next, removeCredentials("d:\(id):"))
    }

    public func devicePassword(_ id: String) throws -> String? {
        _ = try state.config.device(id)
        return try read("d:\(id):password")
    }

    public func hasDevicePassword(_ id: String) -> Bool { state.credentials["d:\(id):password"] != nil }

    public func saveTunnel(_ tunnel: TunnelProfile) throws {
        try tunnel.validate()
        var next = state
        upsert(tunnel, in: &next.config.tunnels, id: \.id)
        try PairPayload.validateRoutes(hosts: next.config.hosts, tunnels: next.config.tunnels)
        try commit(next)
    }

    public func deleteTunnel(_ id: String) throws {
        var next = state
        next.config.tunnels.removeAll { $0.id == id }
        try commit(next, removeCredentials("t:\(id):"))
    }

    public func saveEntry(_ entry: NotebookEntry, secret: String? = nil) throws {
        try entry.validate()
        var next = state
        upsert(entry, in: &next.config.notebook, id: \.id)
        var changes: [String: Change] = [:]
        let slot = "nb:\(entry.id):secret"
        if entry.kind != "secret" { changes[slot] = .delete }
        else if let secret {
            guard secret.utf16.count <= 4096 else { throw ConfigError.invalid }
            changes[slot] = secret.isEmpty ? .delete : .set(Data(secret.utf8))
        }
        try commit(next, changes)
    }

    public func deleteEntry(_ id: String) throws {
        var next = state
        next.config.notebook.removeAll { $0.id == id }
        try commit(next, removeCredentials("nb:\(id):"))
    }

    public func notebookSecret(_ id: String) throws -> String? {
        guard state.config.notebook.contains(where: { $0.id == id && $0.kind == "secret" })
        else { throw ConfigError.missingItem }
        return try read("nb:\(id):secret")
    }

    public func pin(for address: String) -> HostKeyPin? { state.config.knownHosts[address] }

    public func trust(_ pin: HostKeyPin, address: String) throws {
        try pin.validate()
        if let old = state.config.knownHosts[address] {
            if old != pin { throw ConfigError.pinChanged }
            return
        }
        var next = state
        next.config.knownHosts[address] = pin
        try commit(next)
    }

    public func forgetPin(_ address: String) throws {
        var next = state
        next.config.knownHosts.removeValue(forKey: address)
        try commit(next)
    }

    public func exportSnippet() throws -> SSHConfigSnippet.Export {
        let authenticated = state.config.tunnels.filter { state.credentials["t:\($0.id):proxyPass"] != nil }
        return try SSHConfigSnippet.export(state.config, authenticated: Set(authenticated.map(\.id)))
    }

    public func importSnippet(_ snippet: SSHConfigSnippet) throws -> ImportCounts {
        var next = state
        var used = Set(next.config.hosts.map { $0.title.lowercased() })
        var counts = ImportCounts()
        for var host in snippet.hosts {
            guard !next.config.hosts.contains(where: { $0.id == host.id }) else { throw ConfigError.invalid }
            host.name = SSHConfigSnippet.unique(host.title, used: &used)
            try host.validate()
            next.config.hosts.append(host)
            counts.hosts += 1
        }
        for tunnel in snippet.tunnels {
            guard !next.config.tunnels.contains(where: { $0.id == tunnel.id }) else { throw ConfigError.invalid }
            try tunnel.validate()
            next.config.tunnels.append(tunnel)
            counts.tunnels += 1
        }
        try PairPayload.validateRoutes(hosts: next.config.hosts, tunnels: next.config.tunnels)
        try commit(next)
        return counts
    }

    public func importPair(_ transfer: PairTransfer) throws -> ImportCounts {
        try transfer.checkExpiry()
        return try importPayload(transfer.payload)
    }

    func importPayload(_ payload: PairPayload) throws -> ImportCounts {
        var next = state
        var counts = ImportCounts()
        var allowed: Set<String> = []
        for host in payload.hosts ?? [] {
            if let old = next.config.hosts.first(where: { $0.id == host.id }) {
                guard old.address == host.address, (old.username ?? "") == (host.username ?? "") else {
                    throw ConfigError.hostIdentityConflict
                }
                continue
            }
            next.config.hosts.append(host)
            allowed.formUnion(HostCredentials.allCases.map { "h:\(host.id):\($0.rawValue)" })
            counts.hosts += 1
        }
        for tunnel in payload.tunnels ?? [] where !next.config.tunnels.contains(where: { $0.id == tunnel.id }) {
            next.config.tunnels.append(tunnel)
            allowed.insert("t:\(tunnel.id):proxyPass")
            counts.tunnels += 1
        }
        for entry in payload.notebook ?? [] where !next.config.notebook.contains(where: { $0.id == entry.id }) {
            next.config.notebook.append(entry)
            if entry.kind == "secret" { allowed.insert("nb:\(entry.id):secret") }
            counts.notebook += 1
        }
        let credentials = try payload.validatedCredentials()
        for var device in payload.devices ?? [] where !next.config.devices.contains(where: { $0.id == device.id }) {
            try device.validate()
            if let id = device.route.hostId { _ = try next.config.host(id) }
            let slot = "d:\(device.id):password"
            device.savePassword = credentials[slot] != nil
            next.config.devices.append(device)
            allowed.insert(slot)
            counts.devices += 1
        }
        guard next.config.devices.count <= 500 else { throw ConfigError.invalid }
        for (address, pin) in payload.knownHosts ?? [:] where next.config.knownHosts[address] == nil {
            next.config.knownHosts[address] = pin
            counts.knownHosts += 1
        }
        try PairPayload.validateRoutes(hosts: next.config.hosts, tunnels: next.config.tunnels)
        var changes: [String: Change] = [:]
        for (slot, value) in credentials where allowed.contains(slot) {
            changes[slot] = .set(Data(value.utf8))
        }
        try commit(next, changes)
        counts.credentials = changes.count
        return counts
    }

    private func read(_ slot: String) throws -> String? {
        guard let account = state.credentials[slot], let bytes = try vault.read(account) else { return nil }
        return String(data: bytes, encoding: .utf8)
    }

    private func removeCredentials(_ prefix: String) -> [String: Change] {
        Dictionary(uniqueKeysWithValues: state.credentials.keys.filter { $0.hasPrefix(prefix) }.map { ($0, .delete) })
    }

    private func commit(_ candidate: State, _ changes: [String: Change] = [:]) throws {
        var next = candidate
        var staged: [String] = []
        var retired: [String] = []
        do {
            for (slot, change) in changes {
                if let account = next.credentials.removeValue(forKey: slot) { retired.append(account) }
                if case .set(let value) = change {
                    let account = UUID().uuidString
                    staged.append(account)
                    try vault.write(value, for: account)
                    next.credentials[slot] = account
                }
            }
            if let file {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                let bytes = try JSONEncoder().encode(next)
                #if os(iOS)
                try bytes.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                #else
                try bytes.write(to: file, options: .atomic)
                #endif
            }
        } catch {
            for account in staged { try? vault.delete(account) }
            throw ConfigError.cannotSave
        }
        state = next
        for account in retired { try? vault.delete(account) }
    }
}

private func upsert<T>(_ item: T, in items: inout [T], id: KeyPath<T, String>) {
    if let index = items.firstIndex(where: { $0[keyPath: id] == item[keyPath: id] }) { items[index] = item }
    else { items.append(item) }
}
