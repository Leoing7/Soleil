import Foundation
import Security

/// Shares granted secrets within a process. Automatic reads use the silent store.
/// Startup and actions started by the user can ask the system to authorize a read.
public final class StartupSecretStore: SecretStore, @unchecked Sendable {
    private let backing: any SecretStore
    private let authorizing: any SecretStore
    private let lock = NSLock()
    private let authorizationLock = NSLock()
    private let mutationLock = NSLock()
    private var entries: [String: SecretEntry] = [:]
    private var revisions: [String: UInt64] = [:]
    private var revoked: Set<String> = []
    private var mutating: Set<String> = []
    private var generation: UInt64 = 0

    public init(backing: any SecretStore, authorizing: any SecretStore) {
        self.backing = backing
        self.authorizing = authorizing
    }

    /// Run on a worker: a macOS account authorization can block until the user answers.
    public func prepare(profiles: [ConnectionProfile], authorizingWith interactive: (any SecretStore)? = nil) {
        let started = lock.withLock { generation }
        let accounts = SavedPasswords(store: self).startupBindings(for: profiles)
        for (account, binding) in accounts {
            guard !Task.isCancelled, lock.withLock({ generation == started }) else { return }
            _ = try? authorizedEntry(account: account, matching: binding, generation: started,
                                     using: interactive ?? authorizing)
        }
    }

    /// Prepare the authorized vault once. Device and route eligibility still comes
    /// from each binding. Legacy accounts never trigger a startup data read.
    public func prepare(profiles: [ConnectionProfile], from vault: VaultSecretStore) {
        let started = lock.withLock { generation }
        let allowed = Dictionary(SavedPasswords(store: self).startupBindings(for: profiles),
                                 uniquingKeysWith: { first, _ in first })
        guard !allowed.isEmpty else { return }
        do {
            try authorizationLock.withLock {
                guard !Task.isCancelled else { return }
                let versions = lock.withLock { () -> [String: UInt64]? in
                    guard generation == started else { return nil }
                    return Dictionary(uniqueKeysWithValues: allowed.keys.filter { canRead($0) }
                        .map { ($0, revisions[$0, default: 0]) })
                }
                guard let versions, !versions.isEmpty else { return }
                let loaded = try vault.startupEntries(matching: allowed.filter { versions[$0.key] != nil })
                guard !Task.isCancelled else { return }
                lock.withLock {
                    guard generation == started else { return }
                    for (account, entry) in loaded where canRead(account) && !entry.password.isEmpty {
                        if revisions[account, default: 0] == versions[account],
                           (try? backing.metadata(account: account)) == entry.metadata {
                            entries[account] = entry
                        }
                    }
                }
            }
        } catch {
            // The user can still choose to authorize a read from an actual connection.
        }
    }

    /// Explicit preflight in the settings window. It uses the same bindings and
    /// authorization path as an actual connection, with no network activity.
    public func migrateLegacy(account: String, profiles: [ConnectionProfile]) throws -> Bool {
        guard let vault = authorizing as? VaultSecretStore,
              let eligible = SavedPasswords(store: self).startupBindings(for: profiles)
                .first(where: { $0.account == account }) else { return false }
        let started = lock.withLock { generation }
        guard let entry = try authorizedEntry(account: account, matching: eligible.binding, generation: started,
                                              using: vault),
              !Task.isCancelled, lock.withLock({ generation == started }) else { return false }
        vault.promoteLegacy(account: account, entry: entry)
        return try vault.hasMigrated(account)
    }

    public func clear() {
        lock.withLock {
            generation &+= 1
            entries.removeAll()
        }
    }

    public func read(account: String) throws -> (password: String, binding: String)? {
        try read(account: account, intent: .unattended)
    }

    public func read(account: String, intent: SecretReadIntent) throws -> (password: String, binding: String)? {
        let started = lock.withLock { generation }
        let entry: SecretEntry?
        do {
            entry = try readEntry(account: account)
        } catch let error as SecretStoreError
            where intent == .userInitiated && error.status == errSecInteractionNotAllowed {
            entry = try authorizedEntry(account: account, matching: nil, generation: started, using: authorizing)
        }
        if intent == .userInitiated, let entry, let vault = authorizing as? VaultSecretStore,
           !Task.isCancelled, lock.withLock({ generation == started }) {
            vault.promoteLegacy(account: account, entry: entry)
        }
        return entry.map { ($0.password, $0.metadata.binding) }
    }

    public func readEntry(account: String) throws -> SecretEntry? {
        try lock.withLock {
            guard canRead(account), let current = try backing.metadata(account: account) else {
                entries[account] = nil
                return nil
            }
            if let entry = entries[account], entry.metadata == current { return entry }
            entries[account] = nil
            guard let entry = try backing.readEntry(account: account), entry.metadata == current else { return nil }
            entries[account] = entry
            return entry
        }
    }

    public func binding(account: String) throws -> String? {
        try metadata(account: account)?.binding
    }

    public func metadata(account: String) throws -> SecretMetadata? {
        try lock.withLock {
            guard canRead(account) else { return nil }
            return try backing.metadata(account: account)
        }
    }

    public func write(account: String, password: String, binding: String, label: String) throws {
        try mutate(account) { started in
            try authorizing.write(account: account, password: password, binding: binding, label: label)
            lock.withLock {
                revoked.remove(account)
                if generation == started, let metadata = try? backing.metadata(account: account),
                   metadata.binding == binding {
                    entries[account] = SecretEntry(password: password, metadata: metadata)
                }
            }
        }
    }

    public func delete(account: String) throws {
        try mutate(account) { _ in
            do {
                try authorizing.delete(account: account)
                lock.withLock { _ = revoked.remove(account) }
            } catch {
                lock.withLock { _ = revoked.insert(account) }
                throw error
            }
        }
    }

    public func updateBinding(account: String, binding: String) throws {
        try mutate(account) { _ in
            try authorizing.updateBinding(account: account, binding: binding)
        }
    }

    private func canRead(_ account: String) -> Bool {
        !revoked.contains(account) && !mutating.contains(account)
    }

    /// Never hold the cache lock while macOS waits for an ACL response.
    private func authorizedEntry(account: String, matching binding: String?, generation started: UInt64,
                                 using interactive: any SecretStore) throws -> SecretEntry? {
        try authorizationLock.withLock {
            guard !Task.isCancelled else { return nil }
            let snapshot = try lock.withLock { () -> (SecretMetadata, UInt64, SecretEntry?)? in
                guard started == generation, canRead(account), let current = try backing.metadata(account: account),
                      binding == nil || binding == current.binding else { return nil }
                let cached = entries[account].flatMap { $0.metadata == current ? $0 : nil }
                return (current, revisions[account, default: 0], cached)
            }
            guard let (current, revision, cached) = snapshot else { return nil }
            if let cached { return cached }
            guard let authorized = try interactive.readEntry(account: account),
                  authorized.metadata.binding == current.binding, !authorized.password.isEmpty, !Task.isCancelled
            else { return nil }
            return try lock.withLock {
                guard generation == started, revisions[account, default: 0] == revision,
                      canRead(account), try backing.metadata(account: account) == authorized.metadata
                else { return nil }
                entries[account] = authorized
                return authorized
            }
        }
    }

    private func mutate(_ account: String, _ operation: (UInt64) throws -> Void) throws {
        // Serializes mutations without blocking silent reads of other accounts.
        mutationLock.lock()
        defer { mutationLock.unlock() }
        let started = lock.withLock {
            revisions[account, default: 0] &+= 1
            entries[account] = nil
            mutating.insert(account)
            return generation
        }
        defer { lock.withLock { _ = mutating.remove(account) } }
        try operation(started)
    }

}
