import SoleilCore

/// Shared by the device, file browser and remote host entry points.
@MainActor
final class StartupSavedPasswords {
    static let shared = StartupSavedPasswords()

    private let store: StartupSecretStore
    private let vault: VaultSecretStore

    private init() {
        let vault = VaultSecretStore()
        self.vault = vault
        self.store = StartupSecretStore(backing: VaultSecretStore(allowsPrompts: false), authorizing: vault)
    }
    private var started = false
    private var generation: UInt64 = 0
    private var worker: Task<Void, Never>?
    private(set) var preparation: Task<Void, Never>?

    var passwords: SavedPasswords { SavedPasswords(store: store) }

    struct Listing: Sendable {
        let entries: [SavedPasswordEntry]
        let legacyAccounts: Set<String>
        let migratedLegacyAccounts: [String]
    }

    /// 设置 › 安全's list, read on a worker: even an attribute-only query waits on the keychain's
    /// lock, which a pending approval prompt (after an update) can hold for as long as it is up.
    func listing() async throws -> Listing {
        let vault = self.vault
        return try await Task.detached(priority: .userInitiated) {
            Listing(entries: try vault.entries(), legacyAccounts: try vault.legacyAccounts(),
                    migratedLegacyAccounts: try vault.migratedLegacyAccounts())
        }.value
    }

    /// Returns how many legacy copies could not be removed.
    func removeMigratedLegacy(_ accounts: [String]) async -> Int {
        let vault = self.vault
        return await Task.detached(priority: .userInitiated) {
            var failures = 0
            for account in accounts {
                do { try vault.removeMigratedLegacy(account: account) } catch { failures += 1 }
            }
            return failures
        }.value
    }

    func migrate(account: String, profiles: [ConnectionProfile]) async throws -> Bool {
        let store = self.store
        return try await Task.detached(priority: .userInitiated) {
            try store.migrateLegacy(account: account, profiles: profiles)
        }.value
    }

    func prepare(profiles: [ConnectionProfile], verificationEnabled: Bool) {
        guard !started else { return }
        started = true
        // The optional user-presence gate still controls when secret data may be read.
        guard !verificationEnabled, !profiles.isEmpty else { return }
        let store = self.store
        let vault = self.vault
        let preparedGeneration = generation
        let worker = Task.detached(priority: .userInitiated) {
            store.prepare(profiles: profiles, from: vault)
        }
        self.worker = worker
        preparation = Task { [weak self] in
            await worker.value
            guard let self, self.generation == preparedGeneration else { return }
            self.worker = nil
            self.preparation = nil
        }
    }

    func clear() {
        generation &+= 1
        worker?.cancel()
        worker = nil
        preparation = nil
        started = false
        store.clear()
    }

    nonisolated static func readOnWorker(_ lookup: @escaping @Sendable () -> String?) async -> String? {
        let worker = Task.detached(priority: .userInitiated) {
            Task.isCancelled ? nil : lookup()
        }
        return await withTaskCancellationHandler {
            await worker.value
        } onCancel: {
            worker.cancel()
        }
    }
}
