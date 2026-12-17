import Darwin
import Foundation
import Security

/// A single generic-password item holds the credentials. Its attributes carry a
/// non-secret index for the device cards, and its protected data repeats the
/// bindings so an attribute edit cannot redirect a saved password.
public struct VaultSecretStore: SecretStore {
    /// Named after the app's earlier name, LeoRDP. Kept so passwords saved before the rename stay found.
    static let service = "local.leordp.LeoRDP.credentials"
    static let account = "vault-v1"

    private struct Descriptor: Codable, Equatable {
        let binding: String
        let label: String
        let modifiedAt: Date?
        let revision: UUID?

        var metadata: SecretMetadata { SecretMetadata(binding: binding, modifiedAt: modifiedAt, revision: revision) }
    }

    private struct Record: Codable {
        let password: String
        let descriptor: Descriptor

        var entry: SecretEntry { SecretEntry(password: password, metadata: descriptor.metadata) }
    }

    private struct Index: Codable, Equatable {
        var version = 1
        var accounts: [String: Descriptor] = [:]
    }

    private struct Vault: Codable {
        var version = 1
        var accounts: [String: Record] = [:]

        var index: Index { Index(accounts: accounts.mapValues(\.descriptor)) }
    }

    private let legacy: any SecretStore
    private let silentLegacy: any SecretStore
    private let vault: any SecretStore
    private let silentVault: any SecretStore
    private let listLegacy: @Sendable () throws -> [SavedPasswordEntry]
    private let usesFileLock: Bool
    private static let mutationLock = NSLock()

    public init(allowsPrompts: Bool = true) {
        let old = KeychainSecretStore(allowsPrompts: allowsPrompts)
        let quiet = KeychainSecretStore(service: Self.service, allowsPrompts: false)
        self.init(legacy: old, silentLegacy: KeychainSecretStore(allowsPrompts: false), vault: KeychainSecretStore(service: Self.service, allowsPrompts: allowsPrompts),
                  silentVault: quiet, listLegacy: { try old.entries() }, usesFileLock: true)
    }

    init(legacy: any SecretStore, silentLegacy: (any SecretStore)? = nil,
         vault: any SecretStore, silentVault: any SecretStore,
         listLegacy: @escaping @Sendable () throws -> [SavedPasswordEntry] = { [] },
         usesFileLock: Bool = false) {
        self.legacy = legacy
        self.silentLegacy = silentLegacy ?? legacy
        self.vault = vault
        self.silentVault = silentVault
        self.listLegacy = listLegacy
        self.usesFileLock = usesFileLock
    }

    public func metadata(account: String) throws -> SecretMetadata? {
        if let descriptor = try index().accounts[account] { return descriptor.metadata }
        return try legacy.metadata(account: account)
    }

    public func binding(account: String) throws -> String? {
        try metadata(account: account)?.binding
    }

    public func read(account: String) throws -> (password: String, binding: String)? {
        try readEntry(account: account).map { ($0.password, $0.metadata.binding) }
    }

    public func read(account: String, intent: SecretReadIntent) throws -> (password: String, binding: String)? {
        let entry = try intent == .unattended
            ? readEntry(account: account, vault: silentVault, legacy: silentLegacy)
            : readEntry(account: account)
        return entry.map { ($0.password, $0.metadata.binding) }
    }

    public func readEntry(account: String) throws -> SecretEntry? {
        try readEntry(account: account, vault: vault, legacy: legacy)
    }

    private func readEntry(account: String, vault: any SecretStore, legacy: any SecretStore) throws -> SecretEntry? {
        if try index().accounts[account] != nil {
            return try fetch(vault).accounts[account]?.entry
        }
        return try legacy.readEntry(account: account)
    }

    /// Exactly one data read for startup. Legacy items remain attribute-only until
    /// a person connects to that particular device.
    func startupEntries(matching bindings: [String: String]) throws -> [String: SecretEntry] {
        let stored = try index().accounts
        guard bindings.contains(where: { stored[$0.key]?.binding == $0.value }) else { return [:] }
        return try fetch(vault).accounts.mapValues(\.entry)
            .filter { bindings[$0.key] == $0.value.metadata.binding }
    }

    public func entries() throws -> [SavedPasswordEntry] {
        let managed = try index().accounts
        let migrated = managed.map { account, descriptor in
            SavedPasswordEntry(account: account, label: descriptor.label, binding: descriptor.binding)
        }
        return migrated + (try listLegacy()).filter { managed[$0.account] == nil }
    }

    public func legacyAccounts() throws -> Set<String> {
        let managed = try index().accounts
        return Set(try listLegacy().map(\.account).filter { managed[$0] == nil })
    }

    func hasMigrated(_ account: String) throws -> Bool {
        try index().accounts[account] != nil
    }

    /// Copy after an actual user-initiated read. Never open an unrelated window
    /// during migration, and preserve the source until an explicit deletion.
    func promoteLegacy(account: String, entry: SecretEntry) {
        guard !Task.isCancelled, !entry.password.isEmpty,
              (try? index().accounts[account] == nil) == true else { return }
        try? withMutation(interactive: false) {
            guard !Task.isCancelled,
                  try legacy.metadata(account: account) == entry.metadata else { return }
            var current = try fetch(silentVault)
            guard current.accounts[account] == nil else { return }

            let label = (try? listLegacy().first(where: { $0.account == account })?.label) ?? ""
            let descriptor = Descriptor(binding: entry.metadata.binding, label: label,
                                        modifiedAt: entry.metadata.modifiedAt, revision: entry.metadata.revision)
            current.accounts[account] = Record(password: entry.password, descriptor: descriptor)
            try store(current, interactive: false)
        }
    }

    public func write(account: String, password: String, binding: String, label: String) throws {
        try withMutation(interactive: true) {
            var current = try fetch(vault)
            if let old = current.accounts[account], old.password == password,
               old.descriptor.binding == binding, old.descriptor.label == label { return }
            let descriptor = Descriptor(binding: binding, label: label, modifiedAt: Date(), revision: UUID())
            current.accounts[account] = Record(password: password, descriptor: descriptor)
            try store(current, interactive: true)
        }
    }

    public func updateBinding(account: String, binding: String) throws {
        try withMutation(interactive: true) {
            if try index().accounts[account] == nil {
                try legacy.updateBinding(account: account, binding: binding)
                return
            }
            var current = try fetch(vault)
            guard let previous = current.accounts[account] else { return }
            let descriptor = Descriptor(binding: binding, label: previous.descriptor.label,
                                        modifiedAt: Date(), revision: UUID())
            current.accounts[account] = Record(password: previous.password, descriptor: descriptor)
            try store(current, interactive: true)
        }
    }

    public func delete(account: String) throws {
        try withMutation(interactive: true) {
            let isMigrated = try index().accounts[account] != nil
            var current = isMigrated ? try fetch(vault) : Vault()
            // Remove the older copy first. If it is denied, the vault record remains
            // canonical. Otherwise removing the vault record cannot resurrect it.
            if try legacy.metadata(account: account) != nil {
                try legacy.delete(account: account)
            }
            if isMigrated, current.accounts.removeValue(forKey: account) != nil {
                try store(current, interactive: true)
            }
        }
    }

    private func index() throws -> Index {
        guard let attributes = try silentVault.metadata(account: Self.account) else { return Index() }
        return try Self.decodeIndex(attributes.binding)
    }

    private func fetch(_ source: any SecretStore) throws -> Vault {
        guard let entry = try source.readEntry(account: Self.account) else {
            guard try silentVault.metadata(account: Self.account) == nil else {
                throw SecretStoreError(status: errSecDecode)
            }
            return Vault()
        }
        guard let current = try? JSONDecoder().decode(Vault.self, from: Data(entry.password.utf8)),
              current.version == 1, try Self.decodeIndex(entry.metadata.binding) == current.index else {
            throw SecretStoreError(status: errSecDecode)
        }
        return current
    }

    private static func decodeIndex(_ binding: String) throws -> Index {
        guard let index = try? JSONDecoder().decode(Index.self, from: Data(binding.utf8)),
              index.version == 1 else {
            throw SecretStoreError(status: errSecDecode)
        }
        return index
    }

    private func store(_ value: Vault, interactive: Bool) throws {
        let data = String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
        let index = String(decoding: try JSONEncoder().encode(value.index), as: UTF8.self)
        let label = "Soleil 保存的连接凭据"
        if !interactive, let keychain = silentVault as? KeychainSecretStore {
            try keychain.write(account: Self.account, password: data, binding: index, label: label, interactive: false)
        } else {
            try vault.write(account: Self.account, password: data, binding: index, label: label)
        }
    }

    static func lockPath() throws -> String {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        let folder = support.appendingPathComponent("Soleil", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        return folder.appendingPathComponent("credentials.lock").path
    }

    /// Legacy per-device items whose password is already in the vault under the same
    /// binding. Attributes only, so listing them never asks for keychain access.
    public func migratedLegacyAccounts() throws -> [String] {
        let managed = try index().accounts
        return try listLegacy().filter { managed[$0.account]?.binding == $0.binding }.map(\.account)
    }

    /// Delete one legacy copy, only while the vault still holds that account with the
    /// same binding. The vault record is never touched.
    public func removeMigratedLegacy(account: String) throws {
        try withMutation(interactive: true) {
            guard let managed = try index().accounts[account],
                  let old = try legacy.metadata(account: account),
                  old.binding == managed.binding else { return }
            try legacy.delete(account: account)
        }
    }

    private func withMutation<Value>(interactive: Bool, _ body: () throws -> Value) throws -> Value {
        if interactive {
            Self.mutationLock.lock()
        } else if !Self.mutationLock.try() {
            throw SecretStoreError(status: errSecInteractionNotAllowed)
        }
        defer { Self.mutationLock.unlock() }
        guard usesFileLock else { return try body() }

        // A private, content-free lock serializes read/modify/write between app builds.
        // It lives in the user's own Soleil folder: a shared temp directory would let
        // another account create the file first and block every save.
        let path = try Self.lockPath()
        let fd = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == geteuid(),
              info.st_mode & (S_IFMT | 0o777) == S_IFREG | 0o600 else { throw POSIXError(.EACCES) }
        let flags = interactive ? LOCK_EX : LOCK_EX | LOCK_NB
        while flock(fd, flags) != 0 {
            if errno == EINTR { continue }
            if !interactive && errno == EWOULDBLOCK { throw SecretStoreError(status: errSecInteractionNotAllowed) }
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        defer { flock(fd, LOCK_UN) }
        return try body()
    }
}
