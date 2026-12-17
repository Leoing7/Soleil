import XCTest
@testable import SoleilCore

final class ConnectionStoreTests: XCTestCase {
    private var directory: URL!
    private var store: ConnectionStore!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("SoleilCoreTests-\(UUID().uuidString)", isDirectory: true)
        store = ConnectionStore(fileURL: directory.appendingPathComponent("Soleil/connections.json"))
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func sampleProfile(name: String = "Mac mini") -> ConnectionProfile {
        ConnectionProfile(
            name: name, host: "192.168.50.198", port: 3389, username: "leo",
            resolution: .fixed(2560, 1440),
            display: DisplayOptions(windowMode: .windowed, codec: .progressive, dynamicResolution: false,
                                    desktopScalePercent: 150),
            experience: ExperienceOptions(network: .lan, keyboardMode: .text, useUSKeyboardInTextMode: true),
            devices: DeviceOptions(clipboard: .toRemote, sound: .remote, microphone: true, printers: true,
                                   shareFolders: true,
                                   folders: [SharedFolder(name: "docs", path: "/Users/leo/Documents", readOnly: true)]),
            security: SecurityOptions(certificatePolicy: .prompt),
            reconnect: ReconnectOptions(enabled: false, maxRetries: 3),
            wake: WakeOptions(mac: "02:00:00:00:00:01", broadcast: "192.168.50.255",
                              port: 7, wakeBeforeConnect: true, waitSeconds: 120),
            extraArguments: "/log-level:INFO",
            iconID: "macmini",
            createdAt: Date(timeIntervalSince1970: 1_700_000_000),
            lastConnectedAt: Date(timeIntervalSince1970: 1_700_000_500))
    }

    func testLoadMissingFileReturnsEmptyList() throws {
        XCTAssertEqual(try store.load(), [])
    }

    func testRoundTripPreservesAllFields() throws {
        let profiles = [
            sampleProfile(),
            ConnectionProfile(name: "Office", host: "office.example", username: "a",
                              createdAt: Date(timeIntervalSince1970: 1_700_000_000.25)),
        ]
        try store.save(profiles)
        XCTAssertEqual(try store.load(), profiles)
    }

    func testDatesKeepMillisecondsAndAcceptWholeSeconds() throws {
        let now = Date()
        try store.save([ConnectionProfile(name: "a", host: "h", username: "u", createdAt: now)])
        let loaded = try XCTUnwrap(try store.load().first)
        XCTAssertEqual(loaded.createdAt.timeIntervalSince1970, now.timeIntervalSince1970, accuracy: 0.001)

        let json = """
        {"schemaVersion":1,"connections":[{"id":"\(UUID().uuidString)","createdAt":"2025-01-02T03:04:05Z"}]}
        """
        try Data(json.utf8).write(to: store.fileURL)
        XCTAssertEqual(try store.load().first?.createdAt, Date(timeIntervalSince1970: 1_735_787_045))
    }

    func testSaveCreatesDirectoryAndWritesSchemaVersion() throws {
        try store.save([sampleProfile()])
        let data = try Data(contentsOf: store.fileURL)
        let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["schemaVersion"] as? Int, ConnectionStore.schemaVersion)
        XCTAssertEqual((json["connections"] as? [Any])?.count, 1)
    }

    func testAtomicWriteLeavesNoTemporaryFiles() throws {
        try store.save([sampleProfile()])
        try store.save([sampleProfile(), sampleProfile(name: "Second")])
        let files = try FileManager.default.contentsOfDirectory(atPath: store.fileURL.deletingLastPathComponent().path)
        XCTAssertEqual(files, ["connections.json"])
        XCTAssertEqual(try store.load().count, 2)
    }

    func testFileNeverContainsPasswordFields() throws {
        try store.save([sampleProfile()])
        let text = try String(contentsOf: store.fileURL, encoding: .utf8).lowercased()
        XCTAssertFalse(text.contains("password"))
        XCTAssertFalse(text.contains("\"/p:"))
    }

    func testOlderFileWithMissingKeysUsesDefaults() throws {
        try FileManager.default.createDirectory(at: store.fileURL.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        let id = UUID()
        let json = """
        {"schemaVersion":1,"connections":[{"id":"\(id.uuidString)","name":"Old","host":"10.0.0.2","username":"u",
          "display":{"codec":"somethingNew"}}]}
        """
        try Data(json.utf8).write(to: store.fileURL)
        let loaded = try store.load()
        XCTAssertEqual(loaded.count, 1)
        let profile = loaded[0]
        XCTAssertEqual(profile.id, id)
        XCTAssertEqual(profile.port, 3389)
        XCTAssertEqual(profile.resolution, .default)
        XCTAssertEqual(profile.display.codec, .avc444, "unknown enum values fall back to the default")
        XCTAssertTrue(profile.display.dynamicResolution)
        XCTAssertEqual(profile.security.certificatePolicy, .tofu)
        XCTAssertEqual(profile.devices, DeviceOptions())
        XCTAssertEqual(profile.reconnect, ReconnectOptions())
        XCTAssertEqual(profile.wake, WakeOptions())
        XCTAssertEqual(profile.diagnostics, DiagnosticsOptions())
        XCTAssertEqual(profile.sessionDropDestination, .desktop)
        XCTAssertTrue(profile.routes.isEmpty)
        XCTAssertEqual(profile.effectiveRoutes.first?.host, "10.0.0.2")
        XCTAssertEqual(profile.effectiveRoutes.first?.mode, .direct)
        XCTAssertEqual(profile.experience.visualEffects.preset, .followNetwork)
        XCTAssertFalse(profile.experience.persistBitmapCache)
        XCTAssertFalse(profile.experience.quickLatencyTest)
    }

    func testLegacyExperienceWithoutKeyboardSettingsKeepsScancodeMode() throws {
        let json = #"{"id":"00000000-0000-0000-0000-000000000001","name":"Old","experience":{"quickLatencyTest":true}}"#
        let profile = try JSONDecoder().decode(ConnectionProfile.self, from: Data(json.utf8))
        XCTAssertTrue(profile.experience.quickLatencyTest)
        XCTAssertEqual(profile.experience.keyboardMode, .scancode)
        XCTAssertFalse(profile.experience.useUSKeyboardInTextMode)
    }

    func testPartialReliabilitySettingsKeepDefaults() throws {
        let json = """
        {"id":"\(UUID().uuidString)","reconnect":{"enabled":false},"wake":{"mac":"020000000001"}}
        """
        let profile = try JSONDecoder().decode(ConnectionProfile.self, from: Data(json.utf8))
        XCTAssertEqual(profile.reconnect, ReconnectOptions(enabled: false, maxRetries: 8))
        XCTAssertEqual(profile.wake, WakeOptions(mac: "020000000001"))
    }

    func testPartialDiagnosticsSettingsAndUnknownDropDestinationUseDefaults() throws {
        let json = """
        {"id":"\(UUID().uuidString)","diagnostics":{"troubleshootNextConnection":true},"sessionDropDestination":"future"}
        """
        let profile = try JSONDecoder().decode(ConnectionProfile.self, from: Data(json.utf8))
        XCTAssertEqual(profile.diagnostics, DiagnosticsOptions(troubleshootNextConnection: true))
        XCTAssertEqual(profile.sessionDropDestination, .desktop)
    }

    func testLegacyClipboardAndAudioMoveToDevices() throws {
        try FileManager.default.createDirectory(at: store.fileURL.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        let json = """
        {"schemaVersion":1,"connections":[{"id":"\(UUID().uuidString)","name":"Old","host":"h","username":"u",
          "experience":{"clipboard":false,"audio":false,"network":"lan"}}]}
        """
        try Data(json.utf8).write(to: store.fileURL)
        let profile = try XCTUnwrap(try store.load().first)
        XCTAssertEqual(profile.devices.clipboard, .off)
        XCTAssertEqual(profile.devices.sound, .off)
        XCTAssertEqual(profile.experience.network, .lan)

        try store.save([profile])
        let text = try String(contentsOf: store.fileURL, encoding: .utf8)
        XCTAssertTrue(text.contains("\"devices\""))
        XCTAssertEqual(try store.load().first?.devices.clipboard, .off, "the new key wins after saving")
    }

    func testCorruptFileIsMovedAsideAndReported() throws {
        try FileManager.default.createDirectory(at: store.fileURL.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        try Data("{ not json".utf8).write(to: store.fileURL)
        XCTAssertThrowsError(try store.load()) { error in
            guard case let ConnectionStoreError.corrupt(backupURL) = error else {
                return XCTFail("unexpected error \(error)")
            }
            XCTAssertTrue(FileManager.default.fileExists(atPath: backupURL.path))
            XCTAssertTrue(backupURL.lastPathComponent.hasPrefix("connections.corrupt-"))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.fileURL.path))
        XCTAssertEqual(try store.load(), [])
    }

    func testNewerSchemaIsRejectedAndLeftUntouched() throws {
        try FileManager.default.createDirectory(at: store.fileURL.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        let original = Data(#"{"schemaVersion":99,"connections":[]}"#.utf8)
        try original.write(to: store.fileURL)
        XCTAssertThrowsError(try store.load()) { error in
            XCTAssertEqual(error as? ConnectionStoreError, .unsupportedSchema(found: 99, supported: 1))
        }
        XCTAssertEqual(try Data(contentsOf: store.fileURL), original)
    }

    func testDuplicatedProfileGetsNewIdentity() {
        let original = sampleProfile()
        let copy = original.duplicated()
        XCTAssertNotEqual(copy.id, original.id)
        XCTAssertEqual(copy.name, "Mac mini 副本")
        XCTAssertNil(copy.lastConnectedAt)
        XCTAssertEqual(copy.host, original.host)
    }
}
