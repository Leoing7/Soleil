import XCTest
@testable import SoleilCore

final class EditorSectionTests: XCTestCase {
    /// Every issue the validator can raise, one sample each.
    private let everyIssue: [ValidationIssue] = [
        .emptyName, .emptyHost, .invalidHost, .invalidPort, .invalidRoute("x"), .noEnabledRoutes,
        .invalidPreferredRoute, .emptyUsername, .invalidResolution, .invalidDesktopScale,
        .containsNewline(field: "显示名称"), .containsNewline(field: "附加参数"), .extraArguments("x"),
        .invalidFolderName("x"), .duplicateFolderName("x"), .invalidFolderPath("x"),
        .emptySSHHost, .invalidSSHPort, .invalidSSHField("SSH 主机"), .invalidSSHIdentityFile,
        .invalidRemoteProcessName, .emptyWakeMAC, .invalidWakeMAC, .invalidWakeBroadcast,
        .invalidWakePort, .invalidWakeWait, .invalidRemoteSetting("x"),
    ]

    func testEveryStoredSettingHasAPageOrAReason() {
        let stored = ProfileFields(ConnectionProfile()).paths
        let mapped = EditorSection.fields.map(\.path)
        XCTAssertEqual(mapped.count, Set(mapped).count, "a setting is listed twice")
        for path in stored {
            let known = mapped.contains(path) || EditorSection.notInEditor[path] != nil
            XCTAssertTrue(known, "\(path) has no page in the device editor")
        }
        for path in mapped + EditorSection.notInEditor.keys {
            XCTAssertTrue(stored.contains(path), "\(path) is not a stored setting any more")
        }
        XCTAssertTrue(Set(mapped).isDisjoint(with: EditorSection.notInEditor.keys))
    }

    func testEveryPageHasSettings() {
        XCTAssertEqual(Set(EditorSection.fields.map(\.section)), Set(EditorSection.allCases))
    }

    func testEverySettingIsComparable() {
        var profile = ConnectionProfile()
        profile.preferredRouteID = UUID()
        profile.tunnel.port = 22
        profile.display.desktopScalePercent = 150
        profile.remote.system = .windows
        profile.remote.detectedSystem = .windows
        profile.avatarColor = .jade
        let fields = ProfileFields(profile)
        for field in EditorSection.fields {
            XCTAssertNotNil(fields.value(field.path), "\(field.path) cannot be compared")
        }
    }

    func testIssuesGoToThePageWithTheirField() {
        XCTAssertEqual(EditorSection(issue: .emptyName), .connection)
        XCTAssertEqual(EditorSection(issue: .invalidWakeMAC), .connection)
        XCTAssertEqual(EditorSection(issue: .containsNewline(field: "主机地址")), .connection)
        XCTAssertEqual(EditorSection(issue: .containsNewline(field: "附加参数")), .diagnostics)
        XCTAssertEqual(EditorSection(issue: .extraArguments("x")), .diagnostics)
        XCTAssertEqual(EditorSection(issue: .invalidDesktopScale), .display)
        XCTAssertEqual(EditorSection(issue: .duplicateFolderName("Soleil")), .devices)
        XCTAssertEqual(EditorSection(issue: .invalidSSHIdentityFile), .sshOps)
        XCTAssertEqual(EditorSection(issue: .invalidRemoteSetting("x")), .sshOps)
        XCTAssertEqual(EditorSection(issue: .invalidRemoteProcessName), .sshOps)
    }

    func testAFoldWithAProblemIsOnThatProblemsPage() {
        for issue in everyIssue {
            guard let fold = EditorFold(issue: issue) else { continue }
            XCTAssertEqual(fold.section, EditorSection(issue: issue), "\(issue)")
        }
        XCTAssertEqual(EditorFold(issue: .emptyWakeMAC), .wake)
        XCTAssertEqual(EditorFold(issue: .invalidRemoteSetting("x")), .remoteManagement)
        XCTAssertEqual(EditorFold(issue: .invalidRemoteProcessName), .remoteLoad)
        XCTAssertNil(EditorFold(issue: .emptyName))
        XCTAssertNil(EditorFold(issue: .extraArguments("x")))
    }

    func testANewDeviceHasNoChangedPages() {
        XCTAssertEqual(EditorSection.changed(ConnectionProfile()), [])
    }

    func testWhatEveryDeviceFillsInDoesNotMarkAChange() {
        var profile = ConnectionProfile()
        profile.name = "书房"
        profile.host = "10.0.0.2"
        profile.port = 3390
        profile.username = "leo"
        profile.iconID = "laptop"
        profile.routes = [Route(name: "家里", mode: .direct, host: "10.0.0.2")]
        XCTAssertEqual(EditorSection.changed(profile), [])
    }

    func testEachChangeMarksItsOwnPage() {
        let cases: [(EditorSection, (inout ConnectionProfile) -> Void)] = [
            (.connection, { $0.wake.mac = "aa:bb:cc:dd:ee:ff" }),
            (.connection, { $0.reconnect.maxRetries += 1 }),
            (.display, { $0.experience.visualEffects = VisualEffects(preset: .bestQuality) }),
            (.display, { $0.display.desktopScalePercent = 150 }),
            (.input, { $0.experience.keyboardMode = .text }),
            (.input, { $0.experience.useUSKeyboardInTextMode.toggle() }),
            (.input, { $0.experience.macShortcuts.toggle() }),
            (.remoteApps, { $0.remoteApps = [RemoteApp(name: "记事本", program: "notepad.exe")] }),
            (.devices, { $0.transferPriority = .transfer }),
            (.devices, { $0.transferRateLimit = 1_000_000 }),
            (.devices, { $0.devices.microphone.toggle() }),
            (.sshOps, { $0.tunnel.host = "relay.example" }),
            (.sshOps, { $0.remote.preventRemoteSleep.toggle() }),
            (.securityNetwork, { $0.security.certificatePolicy = .ignore }),
            (.securityNetwork, { $0.experience.experimentalUDP.toggle() }),
            (.diagnostics, { $0.diagnostics.troubleshootNextConnection = true }),
            (.diagnostics, { $0.extraArguments = "+auto-reconnect" }),
        ]
        let base = ConnectionProfile()
        for (section, change) in cases {
            var profile = base
            change(&profile)
            XCTAssertEqual(EditorSection.changed(profile, from: base), [section], "\(section)")
        }
    }
}
