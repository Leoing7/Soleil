import Foundation
import Security
import XCTest
@testable import SoleilCore

final class VaultSecretStoreTests: XCTestCase {
    func testCleanupRemovesOnlyLegacyCopiesAlreadyInTheVault() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        let a = ConnectionProfile(name: "A", host: "a.example")
        let b = ConnectionProfile(name: "B", host: "b.example")
        let (accountA, accountB) = (SavedPasswords.account(for: a.id), SavedPasswords.account(for: b.id))
        try SavedPasswords(store: legacy).save("legacy-a", for: a)
        try SavedPasswords(store: legacy).save("legacy-b", for: b)
        let vault = VaultSecretStore(legacy: legacy, vault: archive, silentVault: archive, listLegacy: {
            try [accountA, accountB].compactMap { account in
                try legacy.binding(account: account).map {
                    SavedPasswordEntry(account: account, label: legacy.label(account: account) ?? "", binding: $0)
                }
            }
        })
        XCTAssertTrue(try vault.migratedLegacyAccounts().isEmpty)

        let bindingA = try XCTUnwrap(legacy.binding(account: accountA))
        try vault.write(account: accountA, password: "legacy-a", binding: bindingA, label: "A")
        XCTAssertEqual(try vault.migratedLegacyAccounts(), [accountA])

        try vault.removeMigratedLegacy(account: accountB)
        XCTAssertNotNil(try legacy.binding(account: accountB), "not in the vault: kept")
        try vault.updateBinding(account: accountA, binding: "elsewhere")
        try vault.removeMigratedLegacy(account: accountA)
        XCTAssertNotNil(try legacy.binding(account: accountA), "bindings differ: kept")

        try vault.updateBinding(account: accountA, binding: bindingA)
        try vault.removeMigratedLegacy(account: accountA)
        XCTAssertNil(try legacy.binding(account: accountA))
        XCTAssertEqual(try vault.read(account: accountA)?.password, "legacy-a")
        XCTAssertTrue(try vault.migratedLegacyAccounts().isEmpty)
    }

    func testVaultLockLivesInTheUsersOwnFolder() throws {
        let path = try VaultSecretStore.lockPath()
        XCTAssertFalse(path.hasPrefix("/private/tmp"))
        XCTAssertFalse(path.hasPrefix("/tmp"))
        XCTAssertTrue(path.hasSuffix("/Soleil/credentials.lock"))
    }

    func testStartupReadsOneVaultItemAndDoesNotOpenLegacyItems() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        let legacyRead = VaultProbe(storage: legacy)
        let interactive = VaultProbe(storage: archive)
        let silent = VaultProbe(storage: archive, failure: errSecInteractionNotAllowed)
        let vault = VaultSecretStore(legacy: legacyRead, vault: interactive, silentVault: silent)
        let backing = VaultSecretStore(legacy: legacyRead, vault: silent, silentVault: silent)
        var migrated = ConnectionProfile(name: "Migrated", host: "desk.example", username: "user")
        migrated.tunnel = SSHTunnelOptions(host: "jump.example", username: "ssh")
        let old = ConnectionProfile(name: "Old", host: "old.example", username: "user")
        try SavedPasswords(store: vault).save("rdp-fixture", for: migrated)
        try SavedPasswords(store: vault).save("ssh-fixture", for: migrated, kind: .ssh)
        try SavedPasswords(store: legacy).save("legacy-fixture", for: old)
        interactive.resetReads()

        let startup = StartupSecretStore(backing: backing, authorizing: vault)
        startup.prepare(profiles: [migrated, old], from: vault)

        let saved = SavedPasswords(store: startup)
        XCTAssertEqual(interactive.reads, [VaultSecretStore.account])
        XCTAssertTrue(legacyRead.reads.isEmpty)
        XCTAssertEqual(saved.password(for: migrated, intent: .unattended), "rdp-fixture")
        XCTAssertEqual(saved.password(for: migrated, kind: .ssh, intent: .unattended), "ssh-fixture")
        XCTAssertTrue(silent.reads.isEmpty)
        XCTAssertTrue(saved.hasPassword(for: old))
    }

    func testDeniedStartupVaultReadDoesNotRetryForOtherDevices() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        let a = ConnectionProfile(name: "A", host: "a.example")
        let b = ConnectionProfile(name: "B", host: "b.example")
        let seed = SavedPasswords(store: VaultSecretStore(legacy: legacy, vault: archive, silentVault: archive))
        try seed.save("first", for: a)
        try seed.save("second", for: b)
        let denied = VaultProbe(storage: archive, failure: errSecUserCanceled)
        let quiet = VaultProbe(storage: archive, failure: errSecInteractionNotAllowed)
        let authorizing = VaultSecretStore(legacy: legacy, vault: denied, silentVault: quiet)
        let backing = VaultSecretStore(legacy: legacy, vault: quiet, silentVault: quiet)
        let startup = StartupSecretStore(backing: backing, authorizing: authorizing)

        startup.prepare(profiles: [a, b], from: authorizing)

        XCTAssertEqual(denied.reads, [VaultSecretStore.account])
        XCTAssertTrue(quiet.reads.isEmpty)
    }

    func testLegacyUsesOneAccountAuthorizationAndThenMigrates() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        let a = ConnectionProfile(name: "A", host: "a.example")
        let b = ConnectionProfile(name: "B", host: "b.example")
        try SavedPasswords(store: legacy).save("legacy-a", for: a)
        try SavedPasswords(store: legacy).save("legacy-b", for: b)
        let privateLegacy = VaultProbe(storage: legacy, failure: errSecInteractionNotAllowed)
        let approvedLegacy = VaultProbe(storage: legacy)
        let authorizing = VaultSecretStore(legacy: approvedLegacy, vault: archive, silentVault: archive)
        let backing = VaultSecretStore(legacy: privateLegacy, vault: archive, silentVault: archive)
        let startup = StartupSecretStore(backing: backing, authorizing: authorizing)
        startup.prepare(profiles: [a, b], from: authorizing)
        XCTAssertTrue(approvedLegacy.reads.isEmpty)

        let saved = SavedPasswords(store: startup)
        XCTAssertEqual(saved.password(for: a), "legacy-a")
        XCTAssertEqual(approvedLegacy.reads, [SavedPasswords.account(for: a.id)])
        XCTAssertNotNil(try archive.metadata(account: VaultSecretStore.account))
        startup.clear()
        XCTAssertEqual(saved.password(for: a, intent: .unattended), "legacy-a")
        XCTAssertNil(saved.password(for: b, intent: .unattended))
        XCTAssertEqual(approvedLegacy.reads.count, 1)
        XCTAssertTrue(saved.hasPassword(for: b))
    }

    func testExplicitMigrationCanPrepareOneDeviceWithoutOpeningOthers() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        let target = ConnectionProfile(name: "Device", host: "desk.example", username: "user")
        var changed = target
        changed.host = "new.example"
        try SavedPasswords(store: legacy).save("fixture", for: target)
        let interactive = VaultProbe(storage: legacy)
        let silent = VaultProbe(storage: legacy, failure: errSecInteractionNotAllowed)
        let vault = VaultSecretStore(legacy: interactive, vault: archive, silentVault: archive)
        let backing = VaultSecretStore(legacy: silent, vault: archive, silentVault: archive)
        let starter = StartupSecretStore(backing: backing, authorizing: vault)
        let id = SavedPasswords.account(for: target.id)
        XCTAssertFalse(try starter.migrateLegacy(account: id, profiles: [changed]))
        XCTAssertTrue(interactive.reads.isEmpty)
        XCTAssertTrue(try starter.migrateLegacy(account: id, profiles: [target]))
        XCTAssertEqual(interactive.reads, [id])
    }

    func testLockClearsBulkAuthorizationAndLateResultsAreDiscarded() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: VaultSecretStore(legacy: legacy, vault: archive, silentVault: archive))
            .save("fixture", for: profile)
        let quiet = VaultProbe(storage: archive, failure: errSecInteractionNotAllowed)
        let backing = VaultSecretStore(legacy: legacy, vault: quiet, silentVault: quiet)
        let startup = StartupSecretStore(backing: backing, authorizing: backing)
        let late = VaultProbe(storage: archive, afterRead: { startup.clear() })
        let authorization = VaultSecretStore(legacy: legacy, vault: late, silentVault: quiet)

        startup.prepare(profiles: [profile], from: authorization)

        XCTAssertNil(SavedPasswords(store: startup).password(for: profile, intent: .unattended))
        XCTAssertEqual(late.reads, [VaultSecretStore.account])
    }

    func testDeleteDoesNotRevealRetainedLegacyCopyAndListIsAttributeOnly() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        try legacy.write(account: "one", password: "previous", binding: "old", label: "old label")
        try legacy.write(account: "two", password: "other", binding: "other binding", label: "other label")
        let checked = VaultProbe(storage: archive, failure: errSecInteractionNotAllowed)
        let vault = VaultSecretStore(legacy: legacy, vault: archive, silentVault: checked, listLegacy: {
            [SavedPasswordEntry(account: "one", label: "old label", binding: "old"),
             SavedPasswordEntry(account: "two", label: "other label", binding: "other binding")]
                .filter { (try? legacy.binding(account: $0.account)) != nil }
        })
        try vault.write(account: "one", password: "current", binding: "now", label: "current label")

        XCTAssertEqual(try vault.entries().filter { $0.account == "one" }.map(\.label), ["current label"])
        XCTAssertTrue(checked.reads.isEmpty)
        try vault.delete(account: "one")
        XCTAssertNil(try vault.read(account: "one"))
        XCTAssertNil(try legacy.read(account: "one"))
        XCTAssertEqual(try vault.entries().map(\.account), ["two"])
    }

    func testBindingMustMatchTheProtectedDataAndCorruptIndexIsNotOverwritten() throws {
        let archive = InMemorySecretStore()
        let legacy = InMemorySecretStore()
        let vault = VaultSecretStore(legacy: legacy, vault: archive, silentVault: archive)
        try vault.write(account: "one", password: "sample-fixture", binding: "original", label: "test")
        let saved = try XCTUnwrap(archive.binding(account: VaultSecretStore.account))
        try archive.updateBinding(account: VaultSecretStore.account,
                                  binding: saved.replacingOccurrences(of: "original", with: "tampered"))
        XCTAssertThrowsError(try vault.read(account: "one"))
        XCTAssertThrowsError(try vault.write(account: "two", password: "new-fixture", binding: "valid", label: "test"))
        XCTAssertNil(try vault.metadata(account: "two"))
    }
}

private final class VaultProbe: SecretStore, @unchecked Sendable {
    private let storage: InMemorySecretStore
    private let failure: OSStatus?
    private let afterRead: @Sendable () -> Void
    private let lock = NSLock()
    private var calls: [String] = []

    init(storage: InMemorySecretStore, failure: OSStatus? = nil, afterRead: @escaping @Sendable () -> Void = {}) {
        self.storage = storage
        self.failure = failure
        self.afterRead = afterRead
    }

    var reads: [String] { lock.withLock { calls } }
    func resetReads() { lock.withLock { calls.removeAll() } }

    func read(account: String) throws -> (password: String, binding: String)? {
        lock.withLock { calls.append(account) }
        if let failure { throw SecretStoreError(status: failure) }
        let result = try storage.read(account: account)
        afterRead()
        return result
    }

    func binding(account: String) throws -> String? { try storage.binding(account: account) }

    func write(account: String, password: String, binding: String, label: String) throws {
        try storage.write(account: account, password: password, binding: binding, label: label)
    }

    func delete(account: String) throws { try storage.delete(account: account) }
}
