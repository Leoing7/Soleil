import XCTest
@testable import SoleilCore

final class RemoteCommandTests: XCTestCase {
    private let sh = URL(fileURLWithPath: "/bin/sh")

    // MARK: Scripts

    func testPosixScriptIsQuotedForAnyLoginShell() throws {
        let script = RemoteScript.posix("echo 'it''s' \"$HOME\"")
        XCTAssertTrue(script.command.hasPrefix("/bin/sh -c '"))
        // The quoted command splits back into exactly the original script.
        XCTAssertEqual(try ShellWords.split(script.command), ["/bin/sh", "-c", script.source])
    }

    func testPowerShellScriptIsEncodedAsUTF16LittleEndian() throws {
        let script = RemoteScript.powershell("Write-Output '远程'")
        let parts = script.command.split(separator: " ")
        XCTAssertEqual(parts.first, "powershell")
        XCTAssertTrue(parts.contains("-NonInteractive"))
        let encoded = try XCTUnwrap(parts.last)
        let data = try XCTUnwrap(Data(base64Encoded: String(encoded)))
        XCTAssertEqual(String(data: data, encoding: .utf16LittleEndian), "Write-Output '远程'")
    }

    func testControlArgumentsNeverOpenANewLoginOrAsk() {
        let args = RemoteCommandRunner.controlArguments(socket: "/tmp/cm", host: "mini", command: "uname -s")
        XCTAssertEqual(Array(args.suffix(3)), ["--", "mini", "uname -s"])
        for option in ["BatchMode=yes", "ControlMaster=no", "ProxyCommand=/usr/bin/false",
                       "PasswordAuthentication=no", "PubkeyAuthentication=no", "IdentityAgent=none"] {
            XCTAssertTrue(args.contains(option), option)
        }
        XCTAssertEqual(args.firstIndex(of: "-S").map { args[$0 + 1] }, "/tmp/cm")
        XCTAssertEqual(Array(args.prefix(2)), ["-F", "/dev/null"])
    }

    func testBackgroundAccessNeedsAControlSocketOrAKeyFile() {
        var ssh = SSHTunnelOptions(enabled: true, host: "mini", username: "leo", authentication: .password)
        XCTAssertNil(RemoteCommandRunner.backgroundAccess(for: ssh, controlPath: nil))
        XCTAssertEqual(RemoteCommandRunner.backgroundAccess(for: ssh, controlPath: "/tmp/cm"), .controlSocket("/tmp/cm"))
        XCTAssertNil(RemoteCommandRunner.backgroundAccess(for: ssh, controlPath: "relative"))
        ssh.enabled = false
        XCTAssertNil(RemoteCommandRunner.backgroundAccess(for: ssh, controlPath: "/tmp/cm"),
                     "a socket only counts while the tunnel is on")
        ssh.authentication = .key
        ssh.identityFile = "/Users/leo/.ssh/id_ed25519"
        XCTAssertEqual(RemoteCommandRunner.backgroundAccess(for: ssh, controlPath: nil), .keyFile("/Users/leo/.ssh/id_ed25519"))
        ssh.jumpHosts = "bastion"
        XCTAssertNil(RemoteCommandRunner.backgroundAccess(for: ssh, controlPath: nil))
    }

    func testBackgroundArgumentsMatchTheRemoteLoadSampler() throws {
        var profile = ConnectionProfile(name: "mini", host: "localhost", username: "leo")
        profile.tunnel = SSHTunnelOptions(enabled: true, host: "mini", port: 2222, username: "leo",
                                          authentication: .key, identityFile: "/k")
        let sampler = try XCTUnwrap(RemoteLoadSampler.arguments(for: profile, controlPath: nil))
        let runner = try XCTUnwrap(RemoteCommandRunner.backgroundArguments(
            for: profile.tunnel, controlPath: nil, command: RemoteLoadSampler.command(processName: "")))
        XCTAssertEqual(sampler, runner)
        XCTAssertTrue(runner.contains("StrictHostKeyChecking=yes"))
        XCTAssertEqual(runner.firstIndex(of: "-i").map { runner[$0 + 1] }, "/k")
        XCTAssertEqual(runner.firstIndex(of: "-p").map { runner[$0 + 1] }, "2222")
    }

    // MARK: Running (with /bin/sh standing in for ssh)

    func testRunCollectsOutputStatusAndStderr() async throws {
        let output = try await RemoteCommandRunner.run(arguments: ["-c", "echo out; echo err >&2; exit 3"],
                                                       timeout: .seconds(5), executableURL: sh)
        XCTAssertEqual(output.status, 3)
        XCTAssertEqual(output.text, "out\n")
        XCTAssertEqual(output.stderr, ["err"])
    }

    func testRunPassesInputOnStdin() async throws {
        let output = try await RemoteCommandRunner.run(arguments: ["-c", "cat"], input: Data("ssh-ed25519 AAAA\n".utf8),
                                                       timeout: .seconds(5), executableURL: sh)
        XCTAssertEqual(output.text, "ssh-ed25519 AAAA\n")
    }

    func testExitStatus255IsAConnectionFailure() async {
        do {
            _ = try await RemoteCommandRunner.run(arguments: ["-c", "echo 'Connection refused' >&2; exit 255"],
                                                  timeout: .seconds(5), executableURL: sh)
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(error, .connectionFailed(stderr: ["Connection refused"]))
        }
    }

    func testRunStopsAtTheTimeout() async {
        let start = ContinuousClock.now
        do {
            _ = try await RemoteCommandRunner.run(arguments: ["-c", "sleep 20"], timeout: .milliseconds(300),
                                                  executableURL: sh)
            XCTFail("expected a timeout")
        } catch {
            guard case .timedOut = error else { return XCTFail("\(error)") }
        }
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(5))
    }

    func testRunRefusesTooMuchOutput() async {
        do {
            _ = try await RemoteCommandRunner.run(arguments: ["-c", "yes"], timeout: .seconds(10), outputLimit: 4096,
                                                  executableURL: sh)
            XCTFail("expected an overflow")
        } catch {
            XCTAssertEqual(error, .outputTooLarge)
        }
    }

    func testRunCanBeCancelled() async {
        let task = Task {
            try await RemoteCommandRunner.run(arguments: ["-c", "sleep 20"], timeout: .seconds(30),
                                              executableURL: URL(fileURLWithPath: "/bin/sh"))
        }
        try? await Task.sleep(for: .milliseconds(200))
        task.cancel()
        let result = await task.result
        guard case .failure(let error as RemoteCommandError) = result else { return XCTFail("\(result)") }
        XCTAssertEqual(error, .cancelled)
    }

    // MARK: Against a temporary sshd

    func testControlMasterLogsInOnceAndCarriesCommands() async throws {
        guard let sshd = TemporarySSHD() else { throw XCTSkip("unprivileged sshd is not available") }
        defer { sshd.stop() }
        let master = try await SSHControlMaster.open(options: sshd.tunnelOptions, password: nil,
                                                     timeout: .seconds(20), additionalOptions: sshd.sshOptions)
        defer { master.stop() }
        XCTAssertTrue(master.isRunning)

        let probe = try await master.run(RemoteSystemProbe.posix)
        XCTAssertEqual(RemoteSystemProbe.system(fromPosix: probe), .macOS)

        let echoed = try await master.run(.posix("key=$(cat); printf '%s' \"$key\""), input: Data("ssh-ed25519 AAAA".utf8))
        XCTAssertEqual(echoed.text, "ssh-ed25519 AAAA")

        let info = try await master.run(HostInfoScript.script(for: .macOS), timeout: .seconds(30))
        let parsed = try XCTUnwrap(HostInfoScript.parse(info.text))
        XCTAssertEqual(parsed.system, .macOS)
        XCTAssertNotNil(parsed.osVersion)
        XCTAssertGreaterThan(parsed.memoryTotal ?? 0, 0)

        let socket = master.controlPath
        master.stop()
        for _ in 0..<40 where FileManager.default.fileExists(atPath: socket) { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertFalse(FileManager.default.fileExists(atPath: socket), "the private socket directory is removed")
        do {
            _ = try await RemoteCommandRunner.run(.posix("true"), overControlSocket: socket, host: "127.0.0.1",
                                                  timeout: .seconds(5))
            XCTFail("a stale socket must not open a new login")
        } catch {
            guard case .connectionFailed = error else { return XCTFail("\(error)") }
        }
    }

    func testControlMasterReportsARefusedLogin() async throws {
        guard let sshd = TemporarySSHD() else { throw XCTSkip("unprivileged sshd is not available") }
        defer { sshd.stop() }
        var options = sshd.tunnelOptions
        options.identityFile = sshd.directory.appendingPathComponent("host_key").path
        do {
            let master = try await SSHControlMaster.open(options: options, password: nil, timeout: .seconds(20),
                                                         additionalOptions: sshd.sshOptions)
            master.stop()
            XCTFail("the host key is not an authorized client key")
        } catch {
            guard case .failed(let failure) = error else { return XCTFail("\(error)") }
            XCTAssertTrue(failure.passwordRejected, failure.title)
        }
    }
}
