import XCTest
@testable import SoleilCore

final class SavedPasswordsTests: XCTestCase {
    private var store: InMemorySecretStore!
    private var passwords: SavedPasswords!

    override func setUp() {
        store = InMemorySecretStore()
        passwords = SavedPasswords(store: store)
    }

    private func profile(host: String = "192.168.50.50", port: Int = 3389,
                         username: String = "leo") -> ConnectionProfile {
        ConnectionProfile(name: "测试机", host: host, port: port, username: username)
    }

    func testSaveThenReadBack() throws {
        let p = profile()
        XCTAssertNil(passwords.password(for: p))
        XCTAssertFalse(passwords.hasPassword(for: p))

        try passwords.save("secret-1", for: p)

        XCTAssertEqual(passwords.password(for: p), "secret-1")
        XCTAssertTrue(passwords.hasPassword(for: p))
        XCTAssertEqual(store.label(account: p.id.uuidString), "Soleil：测试机")
    }

    func testSavingAgainReplacesThePassword() throws {
        let p = profile()
        try passwords.save("old", for: p)
        try passwords.save("new", for: p)
        XCTAssertEqual(passwords.password(for: p), "new")
    }

    func testBindingCoversUserAndEndpoint() {
        XCTAssertEqual(SavedPasswords.binding(for: profile()), "leo@192.168.50.50:3389")
        XCTAssertEqual(SavedPasswords.binding(for: profile(host: "Desk.LAN")), "leo@desk.lan:3389")
        XCTAssertEqual(SavedPasswords.binding(for: profile(host: "fe80::1")), "leo@[fe80::1]:3389")
    }

    func testChangedUserOrEndpointDropsThePassword() throws {
        var p = profile()
        try passwords.save("secret", for: p)

        p.username = "admin"
        XCTAssertFalse(passwords.hasPassword(for: p))
        XCTAssertNil(passwords.password(for: p))
        // The stale entry is gone, even after changing the user back.
        p.username = "leo"
        XCTAssertNil(passwords.password(for: p))

        try passwords.save("secret", for: p)
        p.port = 3390
        XCTAssertNil(passwords.password(for: p))
    }

    func testOtherFieldsDoNotAffectThePassword() throws {
        var p = profile()
        try passwords.save("secret", for: p)
        p.name = "改名"
        p.display.windowMode = .fullscreen
        XCTAssertEqual(passwords.password(for: p), "secret")
    }

    func testRemove() throws {
        let p = profile()
        try passwords.save("secret", for: p)
        passwords.remove(for: p.id)
        XCTAssertNil(passwords.password(for: p))
        passwords.remove(for: p.id) // removing again is fine
    }

    func testEmptyPasswordIsNotSaved() throws {
        let p = profile()
        try passwords.save("", for: p)
        XCTAssertFalse(passwords.hasPassword(for: p))
    }

    func testPasswordsAreKeptPerConnection() throws {
        let a = profile()
        let b = profile()
        try passwords.save("a", for: a)
        try passwords.save("b", for: b)
        XCTAssertEqual(passwords.password(for: a), "a")
        XCTAssertEqual(passwords.password(for: b), "b")
    }

    func testDuplicatedConnectionHasNoPassword() throws {
        let original = profile()
        try passwords.save("secret", for: original)
        XCTAssertNil(passwords.password(for: original.duplicated()))
    }

    /// Touches the real login keychain, so it only runs with SOLEIL_KEYCHAIN_TESTS=1.
    func testKeychainRoundTrip() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["SOLEIL_KEYCHAIN_TESTS"] == "1",
                          "set SOLEIL_KEYCHAIN_TESTS=1 to test against the login keychain")
        let keychain = KeychainSecretStore(service: "io.github.leoing7.soleil.tests")
        let account = UUID().uuidString
        defer { try? keychain.delete(account: account) }

        XCTAssertNil(try keychain.read(account: account))
        try keychain.write(account: account, password: "pw-1", binding: "u@h:1", label: "Soleil test")
        XCTAssertEqual(try keychain.binding(account: account), "u@h:1")
        let first = try keychain.read(account: account)
        XCTAssertEqual(first?.password, "pw-1")
        XCTAssertEqual(first?.binding, "u@h:1")

        try keychain.write(account: account, password: "pw-2", binding: "u@h:2", label: "Soleil test")
        XCTAssertEqual(try keychain.read(account: account)?.password, "pw-2")
        XCTAssertEqual(try keychain.binding(account: account), "u@h:2")

        try keychain.delete(account: account)
        XCTAssertNil(try keychain.binding(account: account))
        try keychain.delete(account: account)
    }

    func testFailingStoreMeansNoPassword() {
        struct Failing: SecretStore {
            func read(account: String) throws -> (password: String, binding: String)? {
                throw SecretStoreError(status: errSecUserCanceled)
            }
            func binding(account: String) throws -> String? { throw SecretStoreError(status: errSecUserCanceled) }
            func write(account: String, password: String, binding: String, label: String) throws {
                throw SecretStoreError(status: errSecAuthFailed)
            }
            func delete(account: String) throws {}
        }
        let passwords = SavedPasswords(store: Failing())
        let p = profile()
        XCTAssertNil(passwords.password(for: p))
        XCTAssertFalse(passwords.hasPassword(for: p))
        XCTAssertThrowsError(try passwords.save("x", for: p))
    }
}
