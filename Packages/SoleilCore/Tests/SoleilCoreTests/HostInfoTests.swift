import XCTest
@testable import SoleilCore

final class HostInfoTests: XCTestCase {
    // MARK: Model

    func testOldProfilesDecodeWithDefaultRemoteSettings() throws {
        let json = #"{"id":"6F9619FF-8B86-D011-B42D-00C04FC964FF","name":"mini","host":"localhost"}"#
        let profile = try JSONDecoder().decode(ConnectionProfile.self, from: Data(json.utf8))
        XCTAssertEqual(profile.remote, RemoteManagementOptions())
        XCTAssertNil(profile.remoteSystem)
    }

    func testRemoteSettingsRoundTrip() throws {
        var profile = ConnectionProfile(name: "mini", host: "localhost", username: "leo")
        profile.remote = RemoteManagementOptions(system: .windows, serviceRestart: RDPServiceRestart(method: .custom,
                                                 customCommand: "sudo -n systemctl restart xrdp"), preventRemoteSleep: true)
        let decoded = try JSONDecoder().decode(ConnectionProfile.self, from: JSONEncoder().encode(profile))
        XCTAssertEqual(decoded.remote, profile.remote)
    }

    func testDetectedSystemBelongsToItsSSHServer() {
        var profile = ConnectionProfile(name: "mini", host: "localhost", username: "leo")
        profile.tunnel = SSHTunnelOptions(host: "192.168.50.198", username: "maple")
        profile.recordDetectedSystem(.macOS, for: profile.tunnel.summary)
        XCTAssertEqual(profile.remoteSystem, .macOS)
        profile.tunnel.host = "192.168.50.50"
        XCTAssertNil(profile.remoteSystem, "another server needs a new check")
        profile.remote.system = .windows
        XCTAssertEqual(profile.remoteSystem, .windows, "a system chosen by hand wins")
    }

    func testRestartMethodValidation() {
        XCTAssertEqual(RDPServiceRestart().validationIssues(), [])
        XCTAssertEqual(RDPServiceRestart(method: .launchAgent, launchAgentLabel: "com.prordp.agent").validationIssues(), [])
        XCTAssertFalse(RDPServiceRestart(method: .launchAgent, launchAgentLabel: "a b").validationIssues().isEmpty)
        XCTAssertFalse(RDPServiceRestart(method: .launchAgent, launchAgentLabel: "x'; rm").validationIssues().isEmpty)
        XCTAssertFalse(RDPServiceRestart(method: .application).validationIssues().isEmpty)
        XCTAssertEqual(RDPServiceRestart(method: .application, application: "ProRDP Scroll").validationIssues(), [])
        XCTAssertFalse(RDPServiceRestart(method: .custom, customCommand: "a\nb").validationIssues().isEmpty)
        var profile = ConnectionProfile(name: "mini", host: "localhost", username: "leo")
        profile.remote.serviceRestart = RDPServiceRestart(method: .custom)
        XCTAssertTrue(profile.validationIssues().contains(.invalidRemoteSetting("请填写重启远程桌面服务的命令")))
    }

    func testSystemFromUnameAndIcons() {
        XCTAssertEqual(RemoteSystem(uname: "Darwin\n"), .macOS)
        XCTAssertEqual(RemoteSystem(uname: "Linux"), .linux)
        XCTAssertNil(RemoteSystem(uname: "'uname' is not recognized"))
        XCTAssertEqual(RemoteSystem.macOS.suggestedIconID(modelName: "Mac mini"), "macmini")
        XCTAssertEqual(RemoteSystem.macOS.suggestedIconID(modelName: "MacBook Pro"), "laptop")
        XCTAssertEqual(RemoteSystem.windows.suggestedIconID(modelName: "Virtual Machine"), "cloud")
        XCTAssertEqual(RemoteSystem.linux.suggestedIconID(modelName: nil), "server")
    }

    // MARK: Parsing

    func testParsesMacOutput() throws {
        let text = """
        Last login: noise from a profile
        SOLEIL-HOSTINFO-V1
        system\tmacOS
        osName\tmacOS
        osVersion\t27.2
        osBuild\t26B123
        computerName\tLeo 的 Mac mini
        model\tMac18,5
        modelName\tMac mini
        bootTime\t1764200000
        now\t1764286400
        cpuCount\t12
        load\t1.52 1.40 1.31
        memTotal\t25769803776
        memUsed\t12884901888
        diskTotal\t994662584320
        diskFree\t412316860416
        user\tmaple\tconsole
        user\tmaple\tttys000
        """
        let info = try XCTUnwrap(HostInfoScript.parse(text))
        XCTAssertEqual(info.system, .macOS)
        XCTAssertEqual(info.systemDescription, "macOS 27.2（26B123）")
        XCTAssertEqual(info.computerName, "Leo 的 Mac mini")
        XCTAssertEqual(info.uptime, 86_400)
        XCTAssertEqual(info.loadAverage, [1.52, 1.40, 1.31])
        XCTAssertEqual(info.cpuCount, 12)
        XCTAssertEqual(info.memoryUsed, 12_884_901_888)
        XCTAssertEqual(info.users.count, 2)
        XCTAssertNil(info.batteryPercent)
        XCTAssertEqual(info.otherUsers(than: "maple"), [])
    }

    func testParsesWindowsOutputWithCRLF() throws {
        let text = "SOLEIL-HOSTINFO-V1\r\nsystem\twindows\r\nosName\tMicrosoft Windows 11 专业版\r\nosVersion\t10.0.26100\r\n"
            + "cpuPercent\t7\r\nbatteryPercent\t80\r\nbatteryState\t2\r\nuser\tleo\trdp-tcp#0\r\nuser\tanna\tconsole\r\n"
            + "isAdmin\tTrue\r\n"
        let info = try XCTUnwrap(HostInfoScript.parse(text))
        XCTAssertEqual(info.system, .windows)
        XCTAssertEqual(info.osName, "Microsoft Windows 11 专业版")
        XCTAssertEqual(info.cpuPercent, 7)
        XCTAssertEqual(info.batteryState, "接通电源")
        XCTAssertEqual(info.isAdministrator, true)
        XCTAssertEqual(info.otherUsers(than: "LEO").map(\.name), ["anna"])
    }

    func testRejectsOutputWithoutHeaderOrSystem() {
        XCTAssertNil(HostInfoScript.parse("system\tmacOS\n"))
        XCTAssertNil(HostInfoScript.parse("SOLEIL-HOSTINFO-V1\nosName\tx\n"))
        XCTAssertNil(HostInfoScript.parse("SOLEIL-HOSTINFO-V1\nsystem\tplan9\n"))
    }

    func testHostInfoCodableForTheOfflineCache() throws {
        var info = HostInfo(system: .linux, fetchedAt: Date(timeIntervalSince1970: 1_000))
        info.users = [HostInfo.User(name: "leo", session: "pts/0")]
        info.loadAverage = [0.5]
        XCTAssertEqual(try JSONDecoder().decode(HostInfo.self, from: JSONEncoder().encode(info)), info)
    }

    // MARK: Scripts on this Mac

    func testMacBootTimeExtractsSecondsBeforeMicroseconds() async throws {
        let input = "{ sec = 1795765477, usec = 553466 } Thu Nov 27 2026"
        let command = "printf '%s\\n' '\(input)' | \(HostInfoScript.macOSBootSeconds)"
        let output = try await RemoteCommandRunner.run(arguments: ["-c", command], timeout: .seconds(3),
                                                       executableURL: URL(fileURLWithPath: "/bin/sh"))
        XCTAssertEqual(output.status, 0)
        XCTAssertEqual(output.text.trimmingCharacters(in: .whitespacesAndNewlines), "1795765477")
    }

    func testMacScriptRunsLocally() async throws {
        let script = HostInfoScript.script(for: .macOS)
        let output = try await RemoteCommandRunner.run(arguments: ["-c", script.source], timeout: .seconds(30),
                                                       executableURL: URL(fileURLWithPath: "/bin/sh"))
        XCTAssertEqual(output.status, 0, output.stderr.joined(separator: "\n"))
        let info = try XCTUnwrap(HostInfoScript.parse(output.text))
        XCTAssertEqual(info.osName, "macOS")
        XCTAssertNotNil(info.bootTime)
        XCTAssertGreaterThan(info.uptime ?? 0, 0)
        XCTAssertEqual(info.loadAverage.count, 3)
        XCTAssertGreaterThan(info.memoryUsed ?? 0, 0)
        XCTAssertLessThanOrEqual(info.memoryUsed ?? 0, info.memoryTotal ?? 0)
        XCTAssertGreaterThan(info.diskFree ?? 0, 0)
        XCTAssertNotNil(info.modelName)
    }

    func testLinuxScriptIsValidShell() async throws {
        let script = HostInfoScript.script(for: .linux)
        let output = try await RemoteCommandRunner.run(arguments: ["-n", "-c", script.source], timeout: .seconds(5),
                                                       executableURL: URL(fileURLWithPath: "/bin/sh"))
        XCTAssertEqual(output.status, 0, output.stderr.joined(separator: "\n"))
    }

    func testWindowsScriptFitsTheCommandLine() {
        XCTAssertLessThanOrEqual(HostInfoScript.script(for: .windows).command.utf8.count, RemoteScript.maximumCommandLength)
        XCTAssertLessThanOrEqual(RemoteSystemProbe.windows.command.utf8.count, RemoteScript.maximumCommandLength)
    }
}
