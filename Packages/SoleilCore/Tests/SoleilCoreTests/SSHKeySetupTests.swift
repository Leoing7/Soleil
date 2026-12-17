import Darwin
import Foundation
@testable import SoleilCore
import XCTest

final class SSHKeySetupTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-keys-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func keygen(_ arguments: [String]) async throws -> RemoteCommandOutput {
        try await RemoteCommandRunner.run(arguments: arguments, timeout: .seconds(30),
                                          executableURL: URL(fileURLWithPath: "/usr/bin/ssh-keygen"))
    }

    private func permissions(_ path: String) throws -> Int {
        try XCTUnwrap(FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int)
    }

    func testCreatesOwnKeyOnceWithoutPassphrase() async throws {
        let ssh = directory.appendingPathComponent(".ssh")
        let existing = await SSHKeySetup.existingKey(in: ssh)
        XCTAssertNil(existing)
        let created = try await SSHKeySetup.chooseKey(in: ssh, comment: "soleil@test")
        XCTAssertTrue(created.wasCreated)
        XCTAssertEqual(created.path, SSHKeySetup.newKeyPath(in: ssh))
        XCTAssertTrue(created.publicKey.hasPrefix("ssh-ed25519 "))
        XCTAssertTrue(created.publicKey.hasSuffix(" soleil@test"))
        XCTAssertTrue(created.fingerprint.hasPrefix("SHA256:"))
        XCTAssertEqual(try permissions(created.path), 0o600)
        XCTAssertEqual(try permissions(ssh.path), 0o700)

        let again = try await SSHKeySetup.chooseKey(in: ssh, comment: "soleil@test")
        XCTAssertFalse(again.wasCreated)
        XCTAssertEqual(again.path, created.path)
        XCTAssertEqual(again.publicKey, created.publicKey)
    }

    func testPrefersDefaultKeyOnlyWithoutPassphrase() async throws {
        let ssh = directory.appendingPathComponent(".ssh")
        try FileManager.default.createDirectory(at: ssh, withIntermediateDirectories: true)
        let defaultKey = ssh.appendingPathComponent("id_ed25519").path
        // A throwaway test key; the passphrase only exists in this test.
        _ = try await keygen(["-q", "-t", "ed25519", "-N", "test-only-passphrase", "-f", defaultKey])
        let skipped = try await SSHKeySetup.chooseKey(in: ssh)
        XCTAssertEqual(skipped.path, SSHKeySetup.newKeyPath(in: ssh))

        try FileManager.default.removeItem(atPath: defaultKey)
        try FileManager.default.removeItem(atPath: defaultKey + ".pub")
        _ = try await keygen(["-q", "-t", "ed25519", "-N", "", "-f", defaultKey])
        let chosen = try await SSHKeySetup.chooseKey(in: ssh)
        XCTAssertEqual(chosen.path, defaultKey)
        XCTAssertFalse(chosen.wasCreated)
    }

    func testRefusesOwnKeyThatNeedsPassphrase() async throws {
        let ssh = directory.appendingPathComponent(".ssh")
        try FileManager.default.createDirectory(at: ssh, withIntermediateDirectories: true)
        _ = try await keygen(["-q", "-t", "ed25519", "-N", "test-only-passphrase", "-f", SSHKeySetup.newKeyPath(in: ssh)])
        do throws(SSHKeySetup.SetupError) {
            _ = try await SSHKeySetup.chooseKey(in: ssh)
            XCTFail("expected an error")
        } catch {
            guard case .keygenFailed = error else { return XCTFail("\(error)") }
        }
    }

    /// The install script, run locally with HOME pointing at a temporary folder.
    private func install(_ key: String) async throws -> RemoteCommandOutput {
        let script = "HOME=" + ShellWords.quote(directory.path) + "\n" + SSHKeySetup.installScript.source
        return try await RemoteCommandRunner.run(arguments: ["-c", script], input: Data((key + "\n").utf8),
                                                 timeout: .seconds(10), executableURL: URL(fileURLWithPath: "/bin/sh"))
    }

    func testInstallScriptAddsKeyOnce() async throws {
        let key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK1dH1mWrb2bL0q0r5Q1Vf0hS1QxH7wq1x2s3d4f5g6h soleil@test"
        let authorized = directory.appendingPathComponent(".ssh/authorized_keys").path
        try FileManager.default.createDirectory(at: directory.appendingPathComponent(".ssh"),
                                                withIntermediateDirectories: true)
        try "ssh-rsa AAAAexisting other@host\n".write(toFile: authorized, atomically: true, encoding: .utf8)

        let first = try await install(key)
        XCTAssertEqual(SSHKeySetup.installOutcome(first), .added)
        let second = try await install(key)
        XCTAssertEqual(SSHKeySetup.installOutcome(second), .alreadyPresent)
        let lines = try String(contentsOfFile: authorized, encoding: .utf8).split(separator: "\n")
        XCTAssertEqual(lines, ["ssh-rsa AAAAexisting other@host", Substring(key)])

        let bad = try await install("not-a-key; touch soleil-should-not-exist")
        XCTAssertNotEqual(bad.status, 0)
        if case .failed = SSHKeySetup.installOutcome(bad) {} else { XCTFail("bad key accepted") }
        XCTAssertEqual(try String(contentsOfFile: authorized, encoding: .utf8).split(separator: "\n").count, 2)
        XCTAssertTrue(SSHKeySetup.installScript.command.count < RemoteScript.maximumCommandLength)
    }

    func testInstallScriptCreatesPrivateFiles() async throws {
        let key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK1dH1mWrb2bL0q0r5Q1Vf0hS1QxH7wq1x2s3d4f5g6h soleil@test"
        let output = try await install(key)
        XCTAssertEqual(SSHKeySetup.installOutcome(output), .added)
        XCTAssertEqual(try permissions(directory.appendingPathComponent(".ssh").path), 0o700)
        XCTAssertEqual(try permissions(directory.appendingPathComponent(".ssh/authorized_keys").path), 0o600)
    }

    func testVerifyUsesOnlyTheKey() {
        var options = SSHTunnelOptions()
        options.host = "mini.local"
        options.port = 2222
        options.username = "maple"
        options.authentication = .password
        let arguments = SSHKeySetup.verifyArguments(for: options, keyPath: "/tmp/k")
        let joined = arguments.joined(separator: " ")
        XCTAssertTrue(joined.contains("BatchMode=yes"))
        XCTAssertTrue(joined.contains("PasswordAuthentication=no"))
        XCTAssertTrue(joined.contains("KbdInteractiveAuthentication=no"))
        XCTAssertTrue(joined.contains("IdentitiesOnly=yes"))
        XCTAssertTrue(joined.contains("IdentityAgent=none"))
        XCTAssertTrue(joined.contains("-i /tmp/k"))
        XCTAssertFalse(joined.contains("PreferredAuthentications=password"))
        XCTAssertEqual(Array(arguments.suffix(3)), ["--", "mini.local", "true"])

        let applied = SSHKeySetup.applying(SSHKeySetup.Key(path: "/tmp/k", publicKey: "ssh-ed25519 A", fingerprint: "",
                                                           wasCreated: true), to: options)
        XCTAssertEqual(applied.authentication, .key)
        XCTAssertEqual(applied.identityFile, "/tmp/k")
        XCTAssertEqual(applied.host, options.host)
    }

    func testWindowsStepsNameTheUser() {
        XCTAssertTrue(SSHKeySetup.windowsSteps(user: "leo")[0].contains("C:\\Users\\leo\\.ssh\\authorized_keys"))
        XCTAssertTrue(SSHKeySetup.windowsSteps(user: "")[0].contains("<用户名>"))
    }
}
