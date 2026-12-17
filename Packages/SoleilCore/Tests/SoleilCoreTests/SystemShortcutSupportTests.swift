import Foundation
import XCTest
@testable import SoleilCore

@MainActor
final class SystemShortcutSupportTests: XCTestCase {
    func testEngineEnvironmentUsesDeviceDefaultAndExplicitMode() async {
        var profile = ConnectionProfile()
        profile.iconID = "windows"
        XCTAssertEqual(FreeRDPArgBuilder().environment(for: profile)[SystemShortcutOptions.modeEnvironmentKey], "off")
        profile.iconID = "macmini"
        let defaults = FreeRDPArgBuilder().environment(for: profile)
        XCTAssertEqual(defaults[SystemShortcutOptions.modeEnvironmentKey], "fullscreen")
        XCTAssertEqual(defaults[SystemShortcutOptions.groupsEnvironmentKey], "app-switcher,spotlight,app-menu")
        profile.experience.systemShortcuts.mode = .off
        XCTAssertEqual(FreeRDPArgBuilder().environment(for: profile)[SystemShortcutOptions.modeEnvironmentKey], "off")
    }

    func testEngineGroupsKeepLocalVolumeAndCanBeEntirelyDisabled() async {
        var profile = ConnectionProfile()
        profile.experience.systemShortcuts = SystemShortcutOptions(mode: .focused, groups: [.media, .screenshot])
        profile.devices.sound = .local
        let builder = FreeRDPArgBuilder()
        XCTAssertEqual(builder.environment(for: profile)[SystemShortcutOptions.groupsEnvironmentKey], "screenshot,media")
        profile.devices.sound = .remote
        XCTAssertEqual(builder.environment(for: profile)[SystemShortcutOptions.groupsEnvironmentKey], "screenshot,media,media-volume")
        profile.experience.systemShortcuts.groups = []
        XCTAssertEqual(builder.environment(for: profile)[SystemShortcutOptions.groupsEnvironmentKey], "")
    }

    func testPermissionProbeUsesFixedArgumentAndRecognizesOnlyHelperStatus() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let probe = directory.appendingPathComponent("test-helper")

        for (response, expected) in [("trusted", SystemShortcutPermission.authorized),
                                     ("untrusted", .notAuthorized), ("unexpected", .unavailable)] {
            let script = """
            #!/bin/sh
            test "$#" -eq 1 && test "$1" = "--soleil-shortcut-permission" || exit 2
            printf '%s\\n' '\(response)'
            """
            try Data(script.utf8).write(to: probe)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: probe.path)
            let actual = await SystemShortcutPermission.check(bundledExecutable: probe)
            XCTAssertEqual(actual, expected)
        }
    }
}
