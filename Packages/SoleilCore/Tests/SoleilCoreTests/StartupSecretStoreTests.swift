import Security
import XCTest
@testable import SoleilCore

final class StartupSecretStoreTests: XCTestCase {
    func testStartupAuthorizesOnlyCurrentDeviceAccountsAndRuntimeReusesThem() throws {
        let storage = InMemorySecretStore()
        let raw = SavedPasswords(store: storage)
        var profile = ConnectionProfile(name: "Device", host: "desk.example", username: "user")
        profile.tunnel = SSHTunnelOptions(host: "jump.example", username: "user")
        let changed = ConnectionProfile(name: "Changed", host: "new.example", username: "user")
        var old = changed
        old.host = "old.example"
        let orphan = ConnectionProfile(name: "Orphan", host: "orphan.example")
        try raw.save("rdp-fixture", for: profile)
        try raw.save("ssh-fixture", for: profile, kind: .ssh)
        try raw.save("old-fixture", for: old)
        try raw.save("orphan-fixture", for: orphan)

        let interactive = ProbeStore(storage: storage)
        let silent = ProbeStore(storage: storage, allowsRead: false)
        let store = StartupSecretStore(backing: silent, authorizing: storage)
        let passwords = SavedPasswords(store: store)
        store.prepare(profiles: [profile, changed], authorizingWith: interactive)

        XCTAssertEqual(Set(interactive.reads), Set([SavedPasswords.account(for: profile.id),
                                                   SavedPasswords.account(for: profile.id, kind: .ssh)]))
        let selection = SessionRouteSelection(original: profile)
        for _ in 0..<2 {
            XCTAssertEqual(passwords.password(for: selection), "rdp-fixture")
            XCTAssertEqual(passwords.password(for: profile, kind: .ssh), "ssh-fixture")
        }
        XCTAssertNil(passwords.password(for: SessionRouteSelection(original: changed)))
        XCTAssertTrue(silent.reads.isEmpty)
        XCTAssertEqual(interactive.reads.count, 2)
    }

    func testHasPasswordRemainsTrueDuringAuthorization() throws {
        let storage = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: storage).save("fixture", for: profile)
        let store = StartupSecretStore(backing: ProbeStore(storage: storage, allowsRead: false),
                                       authorizing: storage)
        let passwords = SavedPasswords(store: store)
        let interactive = ProbeStore(storage: storage, afterRead: {
            XCTAssertTrue(passwords.hasPassword(for: SessionRouteSelection(original: profile)))
        })

        store.prepare(profiles: [profile], authorizingWith: interactive)

        XCTAssertEqual(interactive.reads.count, 1)
    }

    func testKeychainAttributeQueryIsIndependentOfAuthorizationLock() throws {
        let keychain = KeychainSecretStore(service: "io.github.leoing7.soleil.metadata-test.\(UUID())", allowsPrompts: false)
        try KeychainSecretStore.withKeychainAccess(interactive: true) {
            // A unique missing service makes this a read-only query without touching user entries.
            XCTAssertNil(try keychain.metadata(account: "fixture"))
        }
    }

    func testLockDuringAuthorizationDropsLateResult() throws {
        let storage = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: storage).save("fixture", for: profile)
        let silent = ProbeStore(storage: storage, allowsRead: false)
        let store = StartupSecretStore(backing: silent, authorizing: storage)
        let interactive = ProbeStore(storage: storage, afterRead: { store.clear() })

        store.prepare(profiles: [profile], authorizingWith: interactive)

        XCTAssertEqual(interactive.reads.count, 1)
        XCTAssertNil(SavedPasswords(store: store).password(for: SessionRouteSelection(original: profile)))
        XCTAssertEqual(silent.reads.count, 1, "after locking, only a prompt-free read is attempted")
    }

    func testPasswordWrittenDuringAuthorizationWinsOverTheOldRead() throws {
        let storage = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: storage).save("old-fixture", for: profile)
        let silent = ProbeStore(storage: storage, allowsRead: false)
        let store = StartupSecretStore(backing: silent, authorizing: storage)
        let passwords = SavedPasswords(store: store)
        let interactive = ProbeStore(storage: storage, afterRead: { try? passwords.save("new-fixture", for: profile) })

        store.prepare(profiles: [profile], authorizingWith: interactive)

        XCTAssertEqual(passwords.password(for: SessionRouteSelection(original: profile)), "new-fixture")
        XCTAssertTrue(silent.reads.isEmpty)
    }

    func testExternalBindingChangeCannotReuseCachedSecret() throws {
        let storage = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: storage).save("fixture", for: profile)
        let account = SavedPasswords.account(for: profile.id)
        let store = StartupSecretStore(backing: ProbeStore(storage: storage, allowsRead: false), authorizing: storage)
        store.prepare(profiles: [profile], authorizingWith: storage)
        XCTAssertEqual(try store.read(account: account)?.password, "fixture")

        try storage.updateBinding(account: account, binding: "user@different.example:3389")

        XCTAssertThrowsError(try store.read(account: account))
        XCTAssertNil(SavedPasswords(store: store).password(for: SessionRouteSelection(original: profile)))
    }

    func testUserInitiatedReadAfterClearCanRequestAuthorization() throws {
        let storage = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: storage).save("fixture", for: profile)
        let silent = ProbeStore(storage: storage, allowsRead: false)
        let interactive = ProbeStore(storage: storage)
        let store = StartupSecretStore(backing: silent, authorizing: interactive)
        store.prepare(profiles: [profile])
        store.clear()

        let passwords = SavedPasswords(store: store)
        let selection = SessionRouteSelection(original: profile)
        XCTAssertEqual(passwords.password(for: selection, intent: .userInitiated), "fixture")
        XCTAssertEqual(interactive.reads.count, 2)
        XCTAssertEqual(silent.reads.count, 1)
        XCTAssertEqual(passwords.password(for: selection, intent: .userInitiated), "fixture")
        XCTAssertEqual(interactive.reads.count, 2, "the second connection reuses the authorized read")
    }

    func testUnattendedReadAfterClearNeverRequestsAuthorization() throws {
        let storage = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: storage).save("fixture", for: profile)
        let silent = ProbeStore(storage: storage, allowsRead: false)
        let interactive = ProbeStore(storage: storage)
        let store = StartupSecretStore(backing: silent, authorizing: interactive)
        store.prepare(profiles: [profile])
        store.clear()

        let passwords = SavedPasswords(store: store)
        XCTAssertNil(passwords.password(for: SessionRouteSelection(original: profile), intent: .unattended))
        XCTAssertNil(passwords.password(for: profile, intent: .unattended))
        XCTAssertEqual(interactive.reads.count, 1)
        XCTAssertEqual(silent.reads.count, 2)
    }

    func testMutationsUseAuthorizingStore() throws {
        let storage = InMemorySecretStore()
        let silent = ProbeStore(storage: storage, allowsRead: false, allowsDelete: false)
        let interactive = ProbeStore(storage: storage)
        let store = StartupSecretStore(backing: silent, authorizing: interactive)

        try store.write(account: "fixture", password: "secret-fixture", binding: "before", label: "Test")
        try store.updateBinding(account: "fixture", binding: "after")
        XCTAssertEqual(try storage.binding(account: "fixture"), "after")
        try store.delete(account: "fixture")
        XCTAssertNil(try storage.binding(account: "fixture"))
        XCTAssertEqual(interactive.mutations, ["write", "update", "delete"])
        XCTAssertTrue(silent.mutations.isEmpty)
    }

    func testRejectedDeletionDoesNotMakeSecretAvailableAgainThisRun() throws {
        let storage = InMemorySecretStore()
        let profile = ConnectionProfile(name: "Device", host: "desk.example")
        try SavedPasswords(store: storage).save("fixture", for: profile)
        let account = SavedPasswords.account(for: profile.id)
        let store = StartupSecretStore(backing: storage, authorizing: ProbeStore(storage: storage, allowsDelete: false))
        store.prepare(profiles: [profile], authorizingWith: storage)

        XCTAssertThrowsError(try store.delete(account: account))

        XCTAssertNil(try store.read(account: account))
        XCTAssertNil(try store.binding(account: account))
        XCTAssertNotNil(try storage.read(account: account), "the OS denied deleting the original")
    }
}

private final class ProbeStore: SecretStore, @unchecked Sendable {
    private enum Denied: Error { case interactiveAccessRequired }

    private let storage: InMemorySecretStore
    private let allowsRead: Bool
    private let allowsDelete: Bool
    private let afterRead: (@Sendable () -> Void)?
    private let lock = NSLock()
    private var accounts: [String] = []
    private var changes: [String] = []

    init(storage: InMemorySecretStore, allowsRead: Bool = true, allowsDelete: Bool = true,
         afterRead: (@Sendable () -> Void)? = nil) {
        self.storage = storage
        self.allowsRead = allowsRead
        self.allowsDelete = allowsDelete
        self.afterRead = afterRead
    }

    var reads: [String] { lock.withLock { accounts } }
    var mutations: [String] { lock.withLock { changes } }

    func read(account: String) throws -> (password: String, binding: String)? {
        lock.withLock { accounts.append(account) }
        guard allowsRead else { throw SecretStoreError(status: errSecInteractionNotAllowed) }
        let found = try storage.read(account: account)
        afterRead?()
        return found
    }

    func binding(account: String) throws -> String? { try storage.binding(account: account) }

    func write(account: String, password: String, binding: String, label: String) throws {
        lock.withLock { changes.append("write") }
        try storage.write(account: account, password: password, binding: binding, label: label)
    }

    func delete(account: String) throws {
        lock.withLock { changes.append("delete") }
        guard allowsDelete else { throw Denied.interactiveAccessRequired }
        try storage.delete(account: account)
    }

    func updateBinding(account: String, binding: String) throws {
        lock.withLock { changes.append("update") }
        try storage.updateBinding(account: account, binding: binding)
    }
}
