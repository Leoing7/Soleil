import XCTest
@testable import SoleilCore

final class SessionDockIconTests: XCTestCase {
    func testRoundTripsAndOlderProfiles() throws {
        for icon in [SessionDockIcon.automatic, .custom("xxx.png")] {
            let profile = ConnectionProfile(dockIcon: icon)
            let data = try JSONEncoder().encode(profile)
            XCTAssertEqual(try JSONDecoder().decode(ConnectionProfile.self, from: data), profile)
            let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            XCTAssertNotNil(object["dockIcon"])
        }
        let legacy = Data(#"{"id":"243B27D8-89BE-4F00-BA49-6F24807EF4AB","name":"书房"}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(ConnectionProfile.self, from: legacy).dockIcon, .automatic)
        // Built-in emblems were removed; a device that chose one shows its initial instead.
        let retired = Data(#"{"id":"243B27D8-89BE-4F00-BA49-6F24807EF4AB","name":"书房","dockIcon":{"preset":{"_0":"amber-sun"}}}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(ConnectionProfile.self, from: retired).dockIcon, .automatic)
        for path in ["/tmp/icon.png", "../icon.png", "data:image/png,invalid"] {
            let data = try JSONEncoder().encode(ConnectionProfile(dockIcon: .custom(path)))
            XCTAssertEqual(try JSONDecoder().decode(ConnectionProfile.self, from: data).dockIcon, .automatic)
        }
    }

    func testMonogramUsesFirstLetterDigitOrCJKCharacter() {
        let cases: [(String, String, String)] = [
            ("书房台式机", "10.0.0.5", "书"),
            ("WORKPC", "", "W"),
            ("office pc", "", "O"),
            ("  2号机", "", "2"),
            ("🖥 工作站", "", "工"),
            ("「客厅」", "", "客"),
            ("élan", "", "É"),
            ("ßeta", "", "ß"),
            ("", "nas.local", "N"),
            ("—", "10.0.0.5", "1"),
            ("1️⃣ 号", "", "1"),
            ("", "", "?"),
        ]
        for (name, host, expected) in cases {
            XCTAssertEqual(SessionDockMonogram.glyph(name: name, host: host), expected, "\(name) / \(host)")
        }
    }

    func testBackupConflictAndNewestSelectionWins() throws {
        var old = ConnectionProfile(name: "书房", host: "office", createdAt: Date(timeIntervalSince1970: 100))
        old.modifiedAt = old.createdAt
        var edited = old
        edited.dockIcon = .custom(for: edited.id)
        XCTAssertEqual(EditorSection.changed(edited, from: old), [.connection])
        XCTAssertEqual(Set([old, edited]).count, 2)
        edited.modifiedAt = old.createdAt.addingTimeInterval(10)
        let data = try ConnectionLibrary(profiles: [edited]).encoded(includingDeletions: false)
        let backup = try ConnectionLibrary.decode(data)
        XCTAssertEqual(backup.profiles, [edited])
        XCTAssertEqual(ConnectionLibrary.importPlan(current: [old], incoming: backup.profiles).conflicts.count, 1)
        XCTAssertEqual(ConnectionLibrary(profiles: [old]).merged(with: backup).profiles, [edited])
        for copy in [edited.duplicated(), ConnectionLibrary.copy(of: edited)] {
            XCTAssertNotEqual(copy.id, edited.id)
            XCTAssertEqual(copy.dockIcon, .custom(for: copy.id))
        }
    }
}
