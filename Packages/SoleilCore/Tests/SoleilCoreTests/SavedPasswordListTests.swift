import XCTest
@testable import SoleilCore

final class SavedPasswordListTests: XCTestCase {
    func testAccountGivesKindAndDevice() {
        let id = UUID()
        let rdp = SavedPasswordEntry(account: id.uuidString, label: "Soleil：书房", binding: "leo@192.168.50.50:3389")
        XCTAssertEqual(rdp.kind, .rdp)
        XCTAssertEqual(rdp.profileID, id)
        XCTAssertEqual(rdp.summary, "leo@192.168.50.50:3389")

        let ssh = SavedPasswordEntry(account: id.uuidString + ".ssh", label: "Soleil SSH：书房",
                                     binding: "ssh:maple@192.168.50.198")
        XCTAssertEqual(ssh.kind, .ssh)
        XCTAssertEqual(ssh.profileID, id)
        XCTAssertEqual(ssh.summary, "maple@192.168.50.198")

        XCTAssertNil(SavedPasswordEntry(account: "something-else", label: "", binding: "").profileID)
    }

    func testRouteBindingSummaryNamesUserAndTargets() throws {
        let store = InMemorySecretStore()
        let passwords = SavedPasswords(store: store)
        var profile = ConnectionProfile(name: "书房", host: "192.168.50.50", port: 3389, username: "leo")
        profile.routes = [Route(name: "局域网", host: "192.168.50.50"), Route(name: "外网", host: "rdp.example.test", port: 13389)]
        try passwords.save("fixture-password", for: SessionRouteSelection(original: profile, route: profile.routes[0]))
        let binding = try XCTUnwrap(store.binding(account: profile.id.uuidString))
        XCTAssertTrue(binding.hasPrefix("routes-v1:"))

        let entry = SavedPasswordEntry(account: profile.id.uuidString, label: "Soleil：书房", binding: binding)
        XCTAssertTrue(entry.summary.hasPrefix("leo · "), entry.summary)
        XCTAssertTrue(entry.summary.contains("192.168.50.50:3389"), entry.summary)
        XCTAssertTrue(entry.summary.contains("rdp.example.test:13389"), entry.summary)
        XCTAssertFalse(entry.summary.contains("fixture-password"))
    }

    func testOrphansAreEntriesWithoutADevice() {
        let kept = UUID()
        let gone = UUID()
        let entries = [
            SavedPasswordEntry(account: kept.uuidString, label: "a", binding: ""),
            SavedPasswordEntry(account: kept.uuidString + ".ssh", label: "b", binding: ""),
            SavedPasswordEntry(account: gone.uuidString, label: "c", binding: ""),
            SavedPasswordEntry(account: "not-a-device", label: "d", binding: ""),
        ]
        XCTAssertEqual(SavedPasswordList.orphans(entries, known: [kept]).map(\.label), ["c", "d"])
    }
}
