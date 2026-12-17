import Foundation
@testable import SoleilCore
import XCTest

final class ServerTuningTests: XCTestCase {
    private let sh = URL(fileURLWithPath: "/bin/sh")

    private func item(_ id: String) throws -> ServerTuning.Item {
        try XCTUnwrap((ServerTuning.windowsItems + ServerTuning.proRDPItems).first { $0.id == id })
    }

    func testWindowsItemsMatchMicrosoftDocumentation() throws {
        XCTAssertEqual(ServerTuning.windowsItems.map(\.id),
                       ["DWMFRAMEINTERVAL", "AVC444ModePreferred", "AVCHardwareEncodePreferred", "bEnumerateHWBeforeSW"])
        let frameRate = try item("DWMFRAMEINTERVAL")
        XCTAssertEqual(frameRate.choices.map(\.id), [.defaultValue, .value("15")])
        XCTAssertEqual(frameRate.registryPath, #"HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations"#)
        for id in ["AVC444ModePreferred", "AVCHardwareEncodePreferred", "bEnumerateHWBeforeSW"] {
            let policy = try item(id)
            XCTAssertEqual(policy.choices.map(\.id), [.value("1"), .value("0"), .defaultValue])
            XCTAssertEqual(policy.registryPath, #"HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services"#)
        }
    }

    func testParsesWindowsReadingAndLabelsCurrentValues() throws {
        let text = """
        SOLEIL-TUNE-V1
        admin\t1
        policy-key\t0
        value\tDWMFRAMEINTERVAL\t40
        value\tAVC444ModePreferred\t-
        value\tAVCHardwareEncodePreferred\t0
        value\tbEnumerateHWBeforeSW\tyes
        value\tSomethingElse\t3
        """
        let reading = try XCTUnwrap(ServerTuning.parseReading(text, target: .windows))
        XCTAssertTrue(reading.isAdministrator)
        XCTAssertFalse(reading.policyKeyExists)
        let frameRate = try item("DWMFRAMEINTERVAL")
        XCTAssertEqual(frameRate.label(for: reading.selection(for: frameRate)), "其他值（40）")
        XCTAssertEqual(reading.selection(for: try item("AVC444ModePreferred")), .defaultValue)
        XCTAssertTrue(reading.canChange(try item("AVC444ModePreferred")))
        XCTAssertEqual(reading.selection(for: try item("AVCHardwareEncodePreferred")), .value("0"))
        XCTAssertFalse(reading.canChange(try item("bEnumerateHWBeforeSW")))
        XCTAssertNil(reading.values["SomethingElse"])

        XCTAssertFalse(ServerTuning.parseReading("SOLEIL-TUNE-V1\nadmin\t0\n", target: .windows)!.isAdministrator)
        XCTAssertNil(ServerTuning.parseReading("garbage", target: .windows))
    }

    func testReadingIgnoresBannerBeforeProtocolMarker() throws {
        let banner = "admin\t1\npolicy-key\t1\nvalue\tDWMFRAMEINTERVAL\t15\ndomain\tbanner.example\n"
        let windows = try XCTUnwrap(ServerTuning.parseReading(
            banner + "SOLEIL-TUNE-V1\r\nvalue\tAVCHardwareEncodePreferred\t0\r\n", target: .windows
        ))
        XCTAssertFalse(windows.isAdministrator)
        XCTAssertFalse(windows.policyKeyExists)
        XCTAssertNil(windows.domain)
        XCTAssertEqual(windows.values, ["AVCHardwareEncodePreferred": "0"])
        XCTAssertNil(ServerTuning.parseReading(banner + "SOLEIL-TUNE-V1\ndomain\t-\n", target: .proRDP))
    }

    func testParsesProRDPReading() throws {
        let text = """
        SOLEIL-TUNE-V1
        domain\tlocal.test.prordp
        pref\tframeRate\t30
        pref\tbitrateMbps\t60
        pref\ttransportMode\ttcp-only
        pref\tworkload\t-
        pref\thiDPI\toff
        """
        let reading = try XCTUnwrap(ServerTuning.parseReading(text, target: .proRDP))
        XCTAssertTrue(reading.isAdministrator)
        XCTAssertEqual(reading.domain, "local.test.prordp")
        XCTAssertEqual(reading.selection(for: try item("frameRate")), .value("30"))
        XCTAssertEqual(reading.selection(for: try item("transportMode")), .value("tcp-only"))
        XCTAssertEqual(reading.selection(for: try item("workload")), .defaultValue)
        XCTAssertEqual(reading.selection(for: try item("hiDPI")), .value("off"))
        XCTAssertEqual(reading.info, ["bitrateMbps": "60"])
        XCTAssertNil(ServerTuning.parseReading("SOLEIL-TUNE-V1\ndomain\t-\n", target: .proRDP))
    }

    func testOnlyChangedSelectionsWriteExactValuesAndDefault() throws {
        let reading = try XCTUnwrap(ServerTuning.parseReading("""
        SOLEIL-TUNE-V1
        admin\t1
        value\tDWMFRAMEINTERVAL\t15
        value\tAVC444ModePreferred\t-
        value\tAVCHardwareEncodePreferred\t1
        value\tbEnumerateHWBeforeSW\t1
        """, target: .windows))

        let changes = ServerTuning.changes(for: reading, selections: [
            "DWMFRAMEINTERVAL": .defaultValue, "AVC444ModePreferred": .defaultValue,
            "AVCHardwareEncodePreferred": .value("0"), "bEnumerateHWBeforeSW": .value("9"),
        ])
        XCTAssertEqual(changes.map(\.id), ["DWMFRAMEINTERVAL", "AVCHardwareEncodePreferred"])
        XCTAssertEqual(changes.map(\.value), [nil, "0"])
        let script = try XCTUnwrap(ServerTuning.windowsWrite(changes.map { ($0.item, $0.value) }))
        XCTAssertTrue(script.source.contains(
            #"Clear-Tune 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations' 'DWMFRAMEINTERVAL'"#))
        XCTAssertTrue(script.source.contains(
            #"Set-Tune 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' 'AVCHardwareEncodePreferred' 0"#))
        XCTAssertFalse(script.source.contains("AVC444ModePreferred"))
        XCTAssertFalse(script.source.contains("bEnumerateHWBeforeSW"))
    }

    func testBackupPersistsBeforeWriteAndKeepsFirstOriginals() throws {
        var reading = try XCTUnwrap(ServerTuning.parseReading("""
        SOLEIL-TUNE-V1
        admin\t1
        policy-key\t0
        value\tDWMFRAMEINTERVAL\t-
        value\tAVC444ModePreferred\t-
        """, target: .windows))
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-tuning-\(UUID())")
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = RemoteHostStore(folder: "server-tuning", base: folder)
        let id = UUID()
        let firstChanges = ServerTuning.changes(for: reading, selections: ["DWMFRAMEINTERVAL": .value("15")])
        let first = try ServerTuning.saveBackup(for: firstChanges, reading: reading, server: "alice@test",
                                                previous: nil, store: store, profileID: id)
        XCTAssertEqual(first.original.count, 1)
        XCTAssertEqual(first.original["DWMFRAMEINTERVAL"], .some(nil))
        XCTAssertFalse(first.createdPolicyKey)
        let loadedFirst = try XCTUnwrap(store.load(ServerTuning.Backup.self, for: id))
        XCTAssertEqual(loadedFirst.original, first.original)
        XCTAssertLessThan(abs(loadedFirst.savedAt.timeIntervalSince(first.savedAt)), 1)

        reading.values["DWMFRAMEINTERVAL"] = "15"
        let secondChanges = ServerTuning.changes(for: reading, selections: [
            "DWMFRAMEINTERVAL": .defaultValue, "AVC444ModePreferred": .value("1"),
        ])
        let merged = try ServerTuning.saveBackup(for: secondChanges, reading: reading, server: "alice@test",
                                                 previous: first, store: store, profileID: id)
        XCTAssertEqual(merged.original["DWMFRAMEINTERVAL"], .some(nil), "the first original wins")
        XCTAssertEqual(merged.original["AVC444ModePreferred"], .some(nil))
        XCTAssertTrue(merged.createdPolicyKey)

        let restore = ServerTuning.restoreChanges(merged, reading: reading)
        XCTAssertEqual(restore.map(\.id), ["DWMFRAMEINTERVAL", "AVC444ModePreferred"])
        XCTAssertTrue(restore.allSatisfy { $0.value == nil })
        let loaded = try XCTUnwrap(store.load(ServerTuning.Backup.self, for: id))
        XCTAssertEqual(loaded.original, merged.original)
        XCTAssertTrue(loaded.createdPolicyKey)
    }

    func testExistingIntegerBackupCanBeRestored() throws {
        let legacy = """
        {"target":"windows","server":"alice@test","savedAt":0,"createdPolicyKey":false,
         "original":{"DWMFRAMEINTERVAL":50,"AVCHardwareEncodePreferred":null}}
        """
        let backup = try JSONDecoder().decode(ServerTuning.Backup.self, from: Data(legacy.utf8))
        let reading = try XCTUnwrap(ServerTuning.parseReading("SOLEIL-TUNE-V1", target: .windows))
        let changes = ServerTuning.restoreChanges(backup, reading: reading)
        XCTAssertEqual(changes.map(\.value), ["50", nil])
        XCTAssertNotNil(ServerTuning.windowsWrite(changes.map { ($0.item, $0.value) }))
    }

    func testWindowsScriptValidatesValuesAndFitsCommandLimit() throws {
        let changes: [(item: ServerTuning.Item, value: String?)] = ServerTuning.windowsItems.map { ($0, "4294967295") }
        let script = try XCTUnwrap(ServerTuning.windowsWrite(changes, removeEmptyPolicyKey: true))
        XCTAssertTrue(script.source.contains("'DWMFRAMEINTERVAL' -1"))
        XCTAssertTrue(script.source.contains("Remove-EmptyKey"))
        XCTAssertTrue(script.source.contains("IsInRole"))
        XCTAssertLessThanOrEqual(script.command.utf8.count, RemoteScript.maximumCommandLength)
        XCTAssertLessThanOrEqual(ServerTuning.windowsRead.command.utf8.count, RemoteScript.maximumCommandLength)
        XCTAssertNil(ServerTuning.windowsWrite([(try item("DWMFRAMEINTERVAL"), "4294967296")]))
        XCTAssertNil(ServerTuning.windowsWrite([(try item("frameRate"), "60")]))
        XCTAssertNil(ServerTuning.windowsWrite([]))
    }

    func testWriteOutcomes() {
        func output(_ text: String) -> RemoteCommandOutput { RemoteCommandOutput(status: 0, stdout: Data(text.utf8), stderr: []) }
        XCTAssertEqual(ServerTuning.writeOutcome(output("SOLEIL-TUNE written\n")), .written)
        XCTAssertEqual(ServerTuning.writeOutcome(output("SOLEIL-TUNE needs-admin\n")), .needsAdministrator)
        XCTAssertEqual(ServerTuning.writeOutcome(output("SOLEIL-TUNE failed Access denied\n")), .failed("Access denied"))
        XCTAssertEqual(ServerTuning.writeOutcome(RemoteCommandOutput(status: 1, stdout: Data(), stderr: ["boom"])),
                       .failed("boom"))
    }

    func testProRDPScriptsAreValidShell() async throws {
        let (read, _) = ServerTuning.proRDPRead(processName: "ProRDP")
        let (write, _) = try XCTUnwrap(ServerTuning.proRDPWrite(domain: "local.example.prordp",
                                                                changes: [(try item("frameRate"), "60")]))
        for script in [read, write] {
            let output = try await RemoteCommandRunner.run(arguments: ["-n", "-c", script.source], timeout: .seconds(5),
                                                           executableURL: sh)
            XCTAssertEqual(output.status, 0, "\(output.stderr)")
        }
        XCTAssertNil(ServerTuning.proRDPWrite(domain: "bad domain", changes: [(try item("frameRate"), "60")]))
        XCTAssertNil(ServerTuning.proRDPWrite(domain: "local.example", changes: [(try item("DWMFRAMEINTERVAL"), "15")]))
        XCTAssertNil(ServerTuning.proRDPWrite(domain: "local.example", changes: []))
        let (_, input) = try XCTUnwrap(ServerTuning.proRDPWrite(domain: "local.example",
                                                                changes: [(try item("frameRate"), nil)]))
        XCTAssertEqual(String(decoding: input, as: UTF8.self), "local.example\nframeRate\t-\n")
    }

    func testProRDPWriteAndRestoreRoundTrip() async throws {
        let domain = "local.example.prordp"
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-tuning-\(UUID())")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let plist = folder.appendingPathComponent("ProRDP.plist")
        try PropertyListSerialization.data(fromPropertyList: [:], format: .xml, options: 0).write(to: plist)
        let reading = try XCTUnwrap(ServerTuning.parseReading("SOLEIL-TUNE-V1\ndomain\t\(domain)", target: .proRDP))
        let changes = ServerTuning.changes(for: reading, selections: [
            "frameRate": .value("60"), "transportMode": .value("performance"),
            "workload": .value("productivity"), "hiDPI": .value("more-space"), "bitrateMbps": .value("20"),
        ])
        let backup = try ServerTuning.saveBackup(for: changes, reading: reading, server: "test", previous: nil,
                                                 store: RemoteHostStore(folder: "backups", base: folder), profileID: UUID())

        let (write, input) = try XCTUnwrap(ServerTuning.proRDPWrite(domain: domain, changes: changes.map { ($0.item, $0.value) }))
        let written = try await runIsolated(write, input: input, plist: plist)
        XCTAssertEqual(ServerTuning.writeOutcome(written), .written, "\(written.stderr)")
        let value = try PropertyListSerialization.propertyList(from: Data(contentsOf: plist), format: nil) as? [String: Any]
        XCTAssertEqual(value?["frameRate"] as? Int, 60)
        XCTAssertEqual(value?["transportMode"] as? String, "performance")
        XCTAssertEqual(value?["workload"] as? String, "productivity")
        XCTAssertEqual(value?["hiDPI"] as? String, "more-space")
        XCTAssertNil(value?["bitrateMbps"])

        let restoreChanges = ServerTuning.restoreChanges(backup, reading: reading)
        let (restore, restoreInput) = try XCTUnwrap(ServerTuning.proRDPWrite(domain: domain,
            changes: restoreChanges.map { ($0.item, $0.value) }))
        let restored = try await runIsolated(restore, input: restoreInput, plist: plist)
        XCTAssertEqual(ServerTuning.writeOutcome(restored), .written, "\(restored.stderr)")
        let remaining = try PropertyListSerialization.propertyList(from: Data(contentsOf: plist), format: nil)
        XCTAssertEqual(remaining as? [String: String], [:])
    }

    private func runIsolated(_ script: RemoteScript, input: Data, plist: URL) async throws -> RemoteCommandOutput {
        // Substitute a plist-backed defaults tool so no command reaches the user preference service.
        let source = #"""
        test_preferences=$1
        defaults() {
          [ "$2" = "local.example.prordp" ] || return 2
          case "$1:$4" in
            "write:-int") plutil -insert "$3" -integer "$5" "$test_preferences" ;;
            "write:-string") plutil -insert "$3" -string "$5" "$test_preferences" ;;
            "read:") plutil -extract "$3" raw "$test_preferences" ;;
            "delete:") plutil -remove "$3" "$test_preferences" ;;
            *) return 2 ;;
          esac
        }

        """# + script.source
        return try await RemoteCommandRunner.run(arguments: ["-c", source, "sh", plist.path], input: input,
                                                timeout: .seconds(10), executableURL: sh)
    }
}
