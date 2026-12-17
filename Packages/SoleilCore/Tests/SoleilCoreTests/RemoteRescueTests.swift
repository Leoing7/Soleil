import XCTest
@testable import SoleilCore

final class RemoteRescueTests: XCTestCase {
    private let sh = URL(fileURLWithPath: "/bin/sh")

    // MARK: Power

    func testPowerActionsPerSystem() {
        XCTAssertEqual(RemotePowerAction.available(on: .windows), [.sleep, .restart, .shutdown])
        XCTAssertEqual(RemotePowerAction.available(on: .macOS), RemotePowerAction.allCases)
        XCTAssertFalse(RemotePowerAction.displaySleep.disconnects)
        XCTAssertTrue(RemotePowerAction.restart.disconnects)
    }

    func testPowerScriptsNeverAskForASudoPassword() {
        for system in [RemoteSystem.macOS, .linux] {
            for action in RemotePowerAction.allCases {
                let source = action.script(for: system).source
                for line in source.split(separator: "\n") where line.contains("sudo") {
                    XCTAssertTrue(line.contains("sudo -n"), "\(system) \(action): \(line)")
                }
            }
        }
        // kAERestart / kAEShutDown, not the variants that show a dialog nobody can answer.
        XCTAssertTrue(RemotePowerAction.restart.script(for: .macOS).source.contains("aevtrest"))
        XCTAssertTrue(RemotePowerAction.shutdown.script(for: .macOS).source.contains("aevtshut"))
        XCTAssertFalse(RemotePowerAction.restart.script(for: .macOS).source.contains("rrst"))
    }

    func testPowerScriptsAreValidShellAndFitWindows() async throws {
        for system in [RemoteSystem.macOS, .linux] {
            for action in RemotePowerAction.allCases {
                // -n only parses: these must never run here.
                let output = try await RemoteCommandRunner.run(arguments: ["-n", "-c", action.script(for: system).source],
                                                               timeout: .seconds(5), executableURL: sh)
                XCTAssertEqual(output.status, 0, "\(system) \(action): \(output.stderr)")
            }
        }
        for action in RemotePowerAction.available(on: .windows) {
            XCTAssertLessThanOrEqual(action.script(for: .windows).command.utf8.count, RemoteScript.maximumCommandLength)
        }
    }

    func testKeepAwakeScriptIsValidShellAndBounded() async throws {
        // -n only parses: running it would start a real caffeinate.
        let output = try await RemoteCommandRunner.run(arguments: ["-n", "-c", RemoteKeepAwake.script.source],
                                                       timeout: .seconds(5), executableURL: sh)
        XCTAssertEqual(output.status, 0, "\(output.stderr)")
        let source = RemoteKeepAwake.script.source
        XCTAssertTrue(source.contains("caffeinate -dims -t 600"))
        XCTAssertTrue(source.contains("systemd-inhibit --what=idle:sleep"))
        XCTAssertFalse(source.contains("sudo"))
        // Each run outlasts the interval, so the remote never sleeps between two runs.
        XCTAssertLessThan(RemoteKeepAwake.interval, .seconds(600))
    }

    func testPowerOutcomes() {
        func output(_ text: String, status: Int32 = 0, stderr: [String] = []) -> RemoteCommandOutput {
            RemoteCommandOutput(status: status, stdout: Data(text.utf8), stderr: stderr)
        }
        XCTAssertEqual(RemotePowerOutcome.from(output: output("SOLEIL-POWER loginwindow\n")), .sent(method: "loginwindow"))
        XCTAssertEqual(RemotePowerOutcome.from(output: output("SOLEIL-POWER needs-admin\n", status: 3)), .needsAdministrator)
        XCTAssertEqual(RemotePowerOutcome.from(output: output("SOLEIL-POWER windows")), .sent(method: "windows"))
        XCTAssertEqual(RemotePowerOutcome.from(output: output("", status: 1, stderr: ["pmset: bad"])), .failed("pmset: bad"))
        XCTAssertEqual(RemotePowerOutcome.from(error: .connectionFailed(stderr: [])), .connectionClosed)
        XCTAssertTrue(RemotePowerOutcome.connectionClosed.succeeded)
        XCTAssertFalse(RemotePowerOutcome.needsAdministrator.succeeded)
        XCTAssertEqual(RemotePowerAction.restart.sudoersExample(system: .macOS, user: "leo"),
                       "leo ALL=(root) NOPASSWD: /sbin/shutdown")
        XCTAssertNil(RemotePowerAction.restart.sudoersExample(system: .windows, user: "leo"))
    }

    // MARK: Rescue (Z)

    func testRescueAppliesWhenTheRDPServerIsTheSSHServer() {
        var profile = ConnectionProfile(name: "mini", host: "192.168.50.198", username: "maple")
        XCTAssertFalse(RDPServiceRescue.applies(to: profile), "no SSH server")
        profile.tunnel = SSHTunnelOptions(enabled: false, host: "192.168.50.198", username: "maple")
        XCTAssertTrue(RDPServiceRescue.applies(to: profile))
        profile.tunnel.host = "192.168.50.5"
        XCTAssertFalse(RDPServiceRescue.applies(to: profile), "another machine")
        profile.tunnel.enabled = true
        profile.host = "localhost"
        XCTAssertTrue(RDPServiceRescue.applies(to: profile), "tunnel to the server's loopback")
        profile.tunnel.jumpHosts = "bastion"
        XCTAssertTrue(RDPServiceRescue.applies(to: profile))
        XCTAssertFalse(RDPServiceRescue.canDetect(profile))
    }

    func testRescueHostOverrideSupportsLocalForwardAndOldProfiles() throws {
        let old = #"{"id":"6F9619FF-8B86-D011-B42D-00C04FC964FF","host":"localhost","tunnel":{"host":"192.0.2.10"},"remote":{"preventRemoteSleep":true}}"#
        var profile = try JSONDecoder().decode(ConnectionProfile.self, from: Data(old.utf8))
        XCTAssertEqual(profile.remote.serviceOnSSHServer, .automatic)
        XCTAssertFalse(RDPServiceRescue.applies(to: profile))
        profile.remote.serviceOnSSHServer = .yes
        let decoded = try JSONDecoder().decode(ConnectionProfile.self, from: JSONEncoder().encode(profile))
        XCTAssertEqual(decoded.remote.serviceOnSSHServer, .yes)
        XCTAssertTrue(RDPServiceRescue.applies(to: decoded))
        profile.host = "192.0.2.10"
        profile.remote.serviceOnSSHServer = .no
        XCTAssertFalse(RDPServiceRescue.applies(to: profile))
        profile.remote.serviceOnSSHServer = .yes
        profile.tunnel.host = ""
        XCTAssertFalse(RDPServiceRescue.applies(to: profile))
    }

    func testServiceStatusLabelsKeepIdentifiersUngrouped() throws {
        let output = "SOLEIL-RESCUE-V1\nlistening\t1\nprocess\t51395\t01:30\t/Applications/ProRDP.app"
        let status = try XCTUnwrap(RDPServiceRescue.parseStatus(output))
        XCTAssertEqual(RDPServiceRescue.portLabel(3389), "端口 3389")
        XCTAssertEqual(status.processes.first?.label, "进程 51395")
    }

    func testScreenSharingPortIsStableAndOutsideTheRDPRange() {
        let id = UUID(uuidString: "6F9619FF-8B86-D011-B42D-00C04FC964FF")!
        let port = RDPServiceRescue.localScreenSharingPort(for: id)
        XCTAssertEqual(port, RDPServiceRescue.localScreenSharingPort(for: id))
        XCTAssertTrue((50_000...59_999).contains(port))
        for _ in 0..<200 {
            XCTAssertTrue((50_000...59_999).contains(RDPServiceRescue.localScreenSharingPort(for: UUID())))
        }
        XCTAssertEqual(RDPServiceRescue.screenSharingURL(host: "127.0.0.1", port: 51234)?.absoluteString,
                       "vnc://127.0.0.1:51234")
        XCTAssertEqual(RDPServiceRescue.screenSharingURL(host: "mini.local")?.absoluteString, "vnc://mini.local")
        XCTAssertEqual(RDPServiceRescue.screenSharingURL(host: "fe80::1")?.absoluteString, "vnc://[fe80::1]")
        XCTAssertEqual(RDPServiceRescue.screenSharingURL(host: "[fe80::1]")?.absoluteString, "vnc://[fe80::1]")
        XCTAssertNil(RDPServiceRescue.screenSharingURL(host: "evil@mini/x"))
        let forward = RDPServiceRescue.forwardArguments(controlPath: "/tmp/cm", host: "mini", localPort: 51234)
        XCTAssertEqual(Array(forward.suffix(6)), ["-O", "forward", "-L", "127.0.0.1:51234:127.0.0.1:5900", "--", "mini"])
        XCTAssertTrue(forward.contains("BatchMode=yes"))
        XCTAssertEqual(RDPServiceRescue.forwardArguments(controlPath: "/tmp/cm", host: "mini", localPort: 51234,
                                                         cancel: true).firstIndex(of: "cancel").map { _ in true }, true)
    }

    func testProcessNameDefaults() {
        var profile = ConnectionProfile(name: "mini", host: "localhost", username: "leo")
        XCTAssertEqual(RDPServiceRescue.processName(for: profile, system: .macOS), "ProRDP")
        XCTAssertEqual(RDPServiceRescue.processName(for: profile, system: .linux), "xrdp")
        profile.diagnostics.remoteProcessName = "ProRDP-Scroll"
        XCTAssertEqual(RDPServiceRescue.processName(for: profile, system: .macOS), "ProRDP-Scroll")
        profile.diagnostics.remoteProcessName = "x; rm -rf"
        XCTAssertEqual(RDPServiceRescue.processName(for: profile, system: .macOS), "ProRDP")
    }

    func testParsesMacStatus() throws {
        let text = """
        SOLEIL-RESCUE-V1
        listening\t1
        process\t1434\t3-02:15:09\t/Users/maple/Applications/ProRDP Scroll.app/Contents/MacOS/ProRDP
        launchd\tapplication.local.maple.prordp-scroll.4565194.4565200
        """
        let status = try XCTUnwrap(RDPServiceRescue.parseStatus(text))
        XCTAssertTrue(status.listening)
        XCTAssertTrue(status.isRunning)
        XCTAssertEqual(status.processes.first?.pid, 1434)
        XCTAssertEqual(status.processes.first?.uptime, TimeInterval(((3 * 24 + 2) * 60 + 15) * 60 + 9))
        XCTAssertEqual(status.applicationPath, "/Users/maple/Applications/ProRDP Scroll.app")
        XCTAssertNil(status.launchAgentLabel, "LaunchServices jobs are plain apps")
    }

    func testParsesWindowsAndLinuxStatus() throws {
        let windows = try XCTUnwrap(RDPServiceRescue.parseStatus(
            "SOLEIL-RESCUE-V1\r\nlistening\t0\r\nservice\tRunning\r\nprocess\t1200\t86400\tC:\\Windows\\System32\\svchost.exe\r\n"))
        XCTAssertFalse(windows.listening)
        XCTAssertEqual(windows.service, "running")
        XCTAssertEqual(windows.processes.first?.uptime, 86_400)
        let linux = try XCTUnwrap(RDPServiceRescue.parseStatus("SOLEIL-RESCUE-V1\nlistening\t0\nservice\tfailed\n"))
        XCTAssertFalse(linux.isRunning)
        XCTAssertNil(RDPServiceRescue.parseStatus("listening\t1\n"), "needs the header")
        XCTAssertNil(RDPServiceRescue.parseStatus("SOLEIL-RESCUE-V1\n"), "needs the listening line")
    }

    func testElapsedTimes() {
        XCTAssertEqual(RDPServiceRescue.parseElapsed("05:07"), 307)
        XCTAssertEqual(RDPServiceRescue.parseElapsed("01:00:00"), 3600)
        XCTAssertEqual(RDPServiceRescue.parseElapsed("2-00:00:01"), 172_801)
        XCTAssertNil(RDPServiceRescue.parseElapsed("abc"))
    }

    func testStatusScriptRunsLocally() async throws {
        let listener = try LocalListener()
        defer { listener.close() }
        // pgrep leaves out its own ancestors, so look for a child of this test instead of launchd.
        let sleeper = Process()
        sleeper.executableURL = URL(fileURLWithPath: "/bin/sleep")
        sleeper.arguments = ["30"]
        try sleeper.run()
        defer { sleeper.terminate() }
        let (script, input) = RDPServiceRescue.status(system: .macOS, processName: "sleep", port: listener.port)
        let output = try await RemoteCommandRunner.run(arguments: ["-c", script.source], input: input,
                                                       timeout: .seconds(20), executableURL: sh)
        let flat = output.text.replacingOccurrences(of: "\n", with: " | ")
        let status = try XCTUnwrap(RDPServiceRescue.parseStatus(output.text), flat)
        XCTAssertTrue(status.processes.contains { $0.pid == Int(sleeper.processIdentifier) }, flat)
        XCTAssertEqual(status.processes.first { $0.pid == Int(sleeper.processIdentifier) }?.executable, "/bin/sleep")

        let closed = RDPServiceRescue.listening(system: .macOS, port: 1)
        let none = try await RemoteCommandRunner.run(arguments: ["-c", closed.0.source], input: closed.1,
                                                     timeout: .seconds(20), executableURL: sh)
        XCTAssertEqual(RDPServiceRescue.parseStatus(none.text)?.listening, false)

        // `swift test` may run where netstat sees no sockets; over SSH it does.
        let probe = try await RemoteCommandRunner.run(arguments: ["-c", "netstat -an -p tcp | head -1"],
                                                      timeout: .seconds(10), executableURL: sh)
        guard !probe.text.isEmpty else { throw XCTSkip("netstat lists no sockets in this test environment") }
        XCTAssertTrue(status.listening, "port \(listener.port): \(flat)")
    }

    func testRestartScriptsParseAndCarryNoUserTextInTheCommand() async throws {
        let method = RDPServiceRestart(method: .application, application: "ProRDP Scroll")
        let (mac, input) = try XCTUnwrap(RDPServiceRescue.restart(system: .macOS, processName: "ProRDP", method: method))
        XCTAssertFalse(mac.command.contains("ProRDP Scroll"), "names go on stdin")
        XCTAssertEqual(input.map { String(decoding: $0, as: UTF8.self) }, "ProRDP\napp\nProRDP Scroll\n")
        for script in [mac, try XCTUnwrap(RDPServiceRescue.restart(system: .linux, processName: "xrdp",
                                                                   method: RDPServiceRestart())).0] {
            let output = try await RemoteCommandRunner.run(arguments: ["-n", "-c", script.source],
                                                           timeout: .seconds(5), executableURL: sh)
            XCTAssertEqual(output.status, 0, output.stderr.joined(separator: "\n"))
        }
        XCTAssertNil(RDPServiceRescue.restart(system: .macOS, processName: "ProRDP",
                                              method: RDPServiceRestart(method: .custom)))
        let windows = try XCTUnwrap(RDPServiceRescue.restart(system: .windows, processName: "TermService",
                                                             method: RDPServiceRestart()))
        XCTAssertLessThanOrEqual(windows.0.command.utf8.count, RemoteScript.maximumCommandLength)
        XCTAssertLessThanOrEqual(RDPServiceRescue.status(system: .windows, processName: "", port: 3389).0.command.utf8.count,
                                 RemoteScript.maximumCommandLength)
    }

    func testRestartOutcomes() {
        func output(_ text: String, status: Int32 = 0) -> RemoteCommandOutput {
            RemoteCommandOutput(status: status, stdout: Data(text.utf8), stderr: [])
        }
        XCTAssertEqual(RDPServiceRescue.parseRestart(output("SOLEIL-RESCUE app /Applications/ProRDP.app\n")),
                       .restarted(how: "app /Applications/ProRDP.app"))
        XCTAssertEqual(RDPServiceRescue.parseRestart(output("SOLEIL-RESCUE needs-admin\n", status: 3)), .needsAdministrator)
        XCTAssertEqual(RDPServiceRescue.parseRestart(output("SOLEIL-RESCUE not-found\n", status: 3)), .notFound)
        XCTAssertEqual(RDPServiceRescue.parseRestart(output("SOLEIL-RESCUE failed open\n", status: 3)), .failed("open"))
        XCTAssertEqual(RDPServiceRescue.parseRestart(output("", status: 1)), .failed("远程命令没有给出结果（退出码 1）。"))
    }

    func testRestartPreview() {
        XCTAssertEqual(RDPServiceRestart(method: .custom, customCommand: "sudo -n systemctl restart xrdp")
            .preview(system: .linux, processName: "xrdp"), "sudo -n systemctl restart xrdp")
        XCTAssertEqual(RDPServiceRestart(method: .launchAgent, launchAgentLabel: "com.prordp.agent")
            .preview(system: .macOS, processName: "ProRDP"), "launchctl kickstart -k gui/<uid>/com.prordp.agent")
        XCTAssertEqual(RDPServiceRestart().preview(system: .windows, processName: "TermService"),
                       "Restart-Service TermService -Force")
    }

    // MARK: Store

    func testHostStoreWritesPrivateFiles() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: base) }
        let store = RemoteHostStore(folder: "host-info", base: base)
        let id = UUID()
        let entry = CachedHostInfo(server: "leo@mini", info: HostInfo(system: .macOS, fetchedAt: Date(timeIntervalSince1970: 1_000)))
        try store.save(entry, for: id)
        try store.save(entry, for: id)
        XCTAssertEqual(store.load(CachedHostInfo.self, for: id), entry)
        let attributes = try FileManager.default.attributesOfItem(atPath: store.url(for: id).path)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        let folder = try FileManager.default.attributesOfItem(atPath: store.directory.path)
        XCTAssertEqual((folder[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: store.directory.path), [id.uuidString + ".json"])
        store.remove(for: id)
        XCTAssertNil(store.load(CachedHostInfo.self, for: id))
    }
}

/// A TCP listener on 127.0.0.1 with a free port, for the status script.
private final class LocalListener {
    let port: Int
    private let fd: Int32

    init() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(.EIO) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard bound == 0, listen(fd, 1) == 0 else {
            Darwin.close(fd)
            throw POSIXError(.EADDRINUSE)
        }
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &length) }
        }
        self.fd = fd
        port = Int(UInt16(bigEndian: address.sin_port))
    }

    func close() { Darwin.close(fd) }
}
