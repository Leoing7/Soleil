import Foundation
import XCTest
@testable import SoleilCore

final class ConnectionLibraryTests: XCTestCase {
    private func profile(_ name: String, id: UUID = UUID(), modified: TimeInterval?) -> ConnectionProfile {
        ConnectionProfile(id: id, name: name, host: "\(name.lowercased()).local",
                          createdAt: Date(timeIntervalSince1970: 1),
                          modifiedAt: modified.map { Date(timeIntervalSince1970: $0) })
    }

    func testNewestCopyWinsPerConnection() {
        let shared = UUID(), other = UUID()
        let mine = ConnectionLibrary(profiles: [profile("Old", id: shared, modified: 100),
                                                profile("Mine", id: other, modified: 300)])
        var theirs = ConnectionLibrary(profiles: [profile("New", id: shared, modified: 200)])
        theirs.profiles[0].lastConnectedAt = nil
        var connected = mine
        connected.profiles[0].lastConnectedAt = Date(timeIntervalSince1970: 500)
        let merged = connected.merged(with: theirs, now: Date(timeIntervalSince1970: 1000))
        XCTAssertEqual(merged.profiles.map(\.name), ["New", "Mine"])
        XCTAssertEqual(merged.profiles[0].lastConnectedAt, Date(timeIntervalSince1970: 500))
        // A tie keeps this Mac's copy.
        let tie = mine.merged(with: ConnectionLibrary(profiles: [profile("Tie", id: shared, modified: 100)]))
        XCTAssertEqual(tie.profiles.first?.name, "Old")
    }

    func testDeletionsSyncUnlessEditedLater() {
        let gone = UUID(), revived = UUID()
        let mine = ConnectionLibrary(profiles: [profile("Gone", id: gone, modified: 100),
                                                profile("Revived", id: revived, modified: 400)])
        let theirs = ConnectionLibrary(deleted: [gone: Date(timeIntervalSince1970: 200),
                                                 revived: Date(timeIntervalSince1970: 300)])
        let merged = mine.merged(with: theirs, now: Date(timeIntervalSince1970: 1000))
        XCTAssertEqual(merged.profiles.map(\.name), ["Revived"])
        XCTAssertEqual(Set(merged.deleted.keys), [gone])
        // New devices from the other Mac arrive.
        let added = ConnectionLibrary().merged(with: mine)
        XCTAssertEqual(added.profiles.count, 2)
        // Old deletions are forgotten.
        let later = merged.merged(with: ConnectionLibrary(), now: Date(timeIntervalSince1970: 200 + 181 * 86400))
        XCTAssertTrue(later.deleted.isEmpty)
    }

    func testImportPlanSortsAddedUnchangedAndConflicts() {
        let same = profile("Same", modified: 1)
        var touched = same
        touched.lastConnectedAt = Date()
        touched.modifiedAt = Date()
        let edited = profile("Edited", modified: 1)
        var editedIncoming = edited
        editedIncoming.port = 3390
        let new = profile("New", modified: 1)
        let plan = ConnectionLibrary.importPlan(current: [same, edited], incoming: [touched, editedIncoming, new])
        XCTAssertEqual(plan.added.map(\.name), ["New"])
        XCTAssertEqual(plan.unchanged.map(\.name), ["Same"])
        XCTAssertEqual(plan.conflicts.map(\.incoming.port), [3390])
        let copy = ConnectionLibrary.copy(of: editedIncoming)
        XCTAssertNotEqual(copy.id, editedIncoming.id)
        XCTAssertEqual(copy.name, "Edited（导入）")
    }

    func testBackupRoundTripAndLegacyFile() throws {
        let id = UUID()
        let library = ConnectionLibrary(profiles: [profile("A", modified: 5)],
                                        deleted: [id: Date(timeIntervalSince1970: 10)])
        let decoded = try ConnectionLibrary.decode(library.encoded())
        XCTAssertEqual(decoded, library)
        let backup = try ConnectionLibrary.decode(library.encoded(includingDeletions: false))
        XCTAssertTrue(backup.deleted.isEmpty)
        XCTAssertFalse(String(decoding: try library.encoded(), as: UTF8.self).contains("password"))

        // A connections.json from before I: no "deleted" key, no "modifiedAt".
        let legacy = Data("""
        {"schemaVersion":1,"connections":[{"id":"\(id.uuidString)","name":"Legacy","host":"h","port":3389}]}
        """.utf8)
        let old = try ConnectionLibrary.decode(legacy)
        XCTAssertEqual(old.profiles.first?.name, "Legacy")
        XCTAssertNil(old.profiles.first?.modifiedAt)
        XCTAssertTrue(old.deleted.isEmpty)
        XCTAssertThrowsError(try ConnectionLibrary.decode(Data(#"{"schemaVersion":9,"connections":[]}"#.utf8)))
    }

    func testStoreKeepsDeletions() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = ConnectionStore(fileURL: folder.appendingPathComponent("connections.json"))
        let id = UUID()
        try store.save(ConnectionLibrary(profiles: [profile("A", modified: 1)],
                                         deleted: [id: Date(timeIntervalSince1970: 3)]))
        let loaded = try store.loadLibrary()
        XCTAssertEqual(loaded.profiles.map(\.name), ["A"])
        XCTAssertEqual(loaded.deleted[id], Date(timeIntervalSince1970: 3))
        XCTAssertEqual(try store.load().map(\.name), ["A"])
    }
}

final class RDPFileTests: XCTestCase {
    private func utf16(_ text: String) -> Data {
        Data([0xFF, 0xFE]) + text.data(using: .utf16LittleEndian)!
    }

    func testImportsTheCommonKeys() throws {
        let text = """
        screen mode id:i:1\r
        desktopwidth:i:1600\r
        desktopheight:i:900\r
        full address:s:pc.example.com:3390\r
        username:s:leo\r
        domain:s:CORP\r
        audiomode:i:2\r
        audiocapturemode:i:1\r
        redirectclipboard:i:0\r
        drivestoredirect:s:*\r
        gatewayhostname:s:gw.example.com\r
        gatewayusagemethod:i:1\r
        alternate shell:s:cmd.exe\r
        session bpp:i:32\r
        password 51:b:01000000D08C9DDF\r
        """
        for data in [utf16(text), Data(text.utf8)] {
            let result = try RDPFile.parse(data).importProfile(name: "Work PC")
            let profile = result.profile
            XCTAssertEqual(profile.name, "Work PC")
            XCTAssertEqual(profile.host, "pc.example.com")
            XCTAssertEqual(profile.port, 3390)
            XCTAssertEqual(profile.username, "CORP\\leo")
            XCTAssertEqual(profile.display.windowMode, .windowed)
            XCTAssertEqual(profile.resolution, ResolutionOption(mode: .fixed, width: 1600, height: 900))
            XCTAssertEqual(profile.devices.sound, .off)
            XCTAssertTrue(profile.devices.microphone)
            XCTAssertEqual(profile.devices.clipboard, .off)
            // Never shares disks on the file's say-so.
            XCTAssertFalse(profile.devices.shareFolders)
            XCTAssertEqual(profile.extraArguments, "/gateway:g:gw.example.com")
            XCTAssertEqual(result.ignoredKeys, ["session bpp"])
            XCTAssertEqual(result.notes.count, 4)
        }
    }

    func testAddresses() {
        XCTAssertEqual(RDPFile.address("10.0.0.2"), RDPFile.Address(host: "10.0.0.2", port: nil))
        XCTAssertEqual(RDPFile.address("[fe80::1]:3390"), RDPFile.Address(host: "fe80::1", port: 3390))
        XCTAssertEqual(RDPFile.address("fe80::1"), RDPFile.Address(host: "fe80::1", port: nil))
        XCTAssertNil(RDPFile.address("host:0"))
        XCTAssertNil(RDPFile.address("bad host"))
        XCTAssertThrowsError(try RDPFile.parse(Data("username:s:x".utf8)).importProfile(name: "x"))
        // Fullscreen with the server port key; a gateway with commas is refused.
        let result = try? RDPFile.parse(Data("""
        full address:s:pc
        server port:i:3391
        screen mode id:i:2
        gatewayhostname:s:gw,u:evil
        """.utf8)).importProfile(name: "")
        XCTAssertEqual(result?.profile.name, "pc")
        XCTAssertEqual(result?.profile.port, 3391)
        XCTAssertEqual(result?.profile.display.windowMode, .fullscreen)
        XCTAssertEqual(result?.profile.resolution.mode, .matchScreen)
        XCTAssertEqual(result?.profile.extraArguments, "")
    }

    func testExportRoundTrips() throws {
        var profile = ConnectionProfile(name: "Mini", host: "fe80::2", port: 3390, username: "leo")
        profile.resolution = ResolutionOption(mode: .fixed, width: 1440, height: 900)
        profile.devices.sound = .remote
        profile.devices.printers = true
        profile.extraArguments = "/gateway:g:gw.local,u:x +fonts"
        let data = RDPFile.exportData(profile)
        XCTAssertEqual([UInt8](data.prefix(2)), [0xFF, 0xFE])
        let text = RDPFile.text(of: data)
        XCTAssertTrue(text.contains("full address:s:[fe80::2]:3390\r\n"))
        XCTAssertTrue(text.contains("gatewayhostname:s:gw.local"))
        XCTAssertFalse(text.lowercased().contains("password"))
        let back = try RDPFile.parse(data).importProfile(name: "Mini").profile
        XCTAssertEqual(back.host, "fe80::2")
        XCTAssertEqual(back.port, 3390)
        XCTAssertEqual(back.username, "leo")
        XCTAssertEqual(back.resolution, profile.resolution)
        XCTAssertEqual(back.devices.sound, .remote)
        XCTAssertTrue(back.devices.printers)
    }
}
