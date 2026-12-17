import Foundation
@testable import SoleilCore
import XCTest

final class SSHKeysTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-keylist-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    func testParsesPublicKeyLines() throws {
        let line = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZm leo@mac mini\n"
        let parsed = try XCTUnwrap(SSHKeys.parsePublicKey(line))
        XCTAssertEqual(parsed.type, "ed25519")
        XCTAssertEqual(parsed.comment, "leo@mac mini")
        XCTAssertNil(SSHKeys.parsePublicKey("not a key"))
        XCTAssertNil(SSHKeys.parsePublicKey("ssh-rsa !!!notbase64"))
        XCTAssertEqual(SSHKeys.parsePublicKey("ecdsa-sha2-nistp256 AAAA")?.type, "ecdsa")
    }

    func testParsesFingerprintAndAgentList() {
        let described = SSHKeys.describeFingerprint("256 SHA256:abcDEF leo@mac (ED25519)\n")
        XCTAssertEqual(described?.bits, 256)
        XCTAssertEqual(described?.fingerprint, "SHA256:abcDEF")
        let agent = SSHKeys.parseAgentList("""
        256 SHA256:one leo@mac (ED25519)
        4096 SHA256:two my key here (RSA)
        garbage
        """)
        XCTAssertEqual(agent.count, 2)
        XCTAssertEqual(agent[1].comment, "my key here")
        XCTAssertEqual(agent[1].type, "rsa")
        XCTAssertEqual(agent[1].bits, 4096)
    }

    func testFileNames() {
        XCTAssertTrue(SSHKeys.isValidFileName("id_ed25519_2"))
        XCTAssertTrue(SSHKeys.isValidFileName("work.key-1"))
        for bad in ["", ".hidden", "-x", "a/b", "名字", "a b", "x.pub", String(repeating: "a", count: 65)] {
            XCTAssertFalse(SSHKeys.isValidFileName(bad), bad)
        }
    }

    func testHostsUsingAKey() {
        func record(_ alias: String, identity: String = "") -> SSHHostRecord {
            SSHHostRecord(alias: alias, entry: SSHConfigEntry(alias: alias, identityFile: identity),
                          resolvedHost: alias, resolvedUser: "", resolvedPort: nil, resolvedJump: "", isEditable: true)
        }
        let home = URL(fileURLWithPath: "/Users/me")
        let records = [record("a"), record("b", identity: "~/.ssh/work"), record("c", identity: "/Users/me/.ssh/id_ed25519"),
                       record("d", identity: "work")]
        func key(_ name: String) -> SSHKeys.Key {
            SSHKeys.Key(path: "/Users/me/.ssh/\(name)", name: name, type: "ed25519", bits: 256, fingerprint: "",
                        comment: "", publicKey: "", hasPrivateKey: true, needsPassphrase: false, modified: nil)
        }
        XCTAssertEqual(SSHKeys.hosts(using: key("id_ed25519"), among: records, homeDirectory: home), ["a", "c"])
        XCTAssertEqual(SSHKeys.hosts(using: key("work"), among: records, homeDirectory: home), ["b", "d"])
    }

    func testGeneratesAndListsKeys() async throws {
        let path = try await SSHKeys.generate(name: "id_ed25519", type: .ed25519, comment: "test@mac\u{7}", in: directory)
        let mode = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int)
        XCTAssertEqual(mode & 0o777, 0o600)
        do {
            try await SSHKeys.generate(name: "id_ed25519", type: .ed25519, comment: "", in: directory)
            XCTFail("an existing key must not be replaced")
        } catch {
            XCTAssertEqual(error, .exists("id_ed25519"))
        }
        XCTAssertEqual(SSHKeys.suggestedFileName(for: .ed25519, in: directory), "id_ed25519_2")
        // A public key without its private half is listed too.
        try FileManager.default.copyItem(atPath: path + ".pub", toPath: directory.appendingPathComponent("lonely.pub").path)

        let keys = await SSHKeys.list(in: directory)
        XCTAssertEqual(keys.map(\.name), ["id_ed25519", "lonely"])
        guard keys.count == 2 else { return }
        let made = keys[0]
        XCTAssertEqual(made.type, "ed25519")
        XCTAssertEqual(made.comment, "test@mac")
        XCTAssertTrue(made.fingerprint.hasPrefix("SHA256:"))
        XCTAssertEqual(made.needsPassphrase, false)
        XCTAssertTrue(made.isUsableForLogin)
        XCTAssertFalse(keys[1].hasPrivateKey)
        XCTAssertFalse(keys[1].isUsableForLogin)
    }

    func testWindowsInstallScriptFitsAndReportsOutcomes() {
        XCTAssertEqual(SSHKeySetup.windowsInstallScript.shell, .powershell)
        XCTAssertLessThan(SSHKeySetup.windowsInstallScript.command.count, RemoteScript.maximumCommandLength)
        func outcome(_ text: String) -> SSHKeySetup.InstallOutcome {
            SSHKeySetup.installOutcome(RemoteCommandOutput(status: 0, stdout: Data(text.utf8), stderr: []))
        }
        XCTAssertEqual(outcome("SOLEIL-KEY added"), .added)
        XCTAssertEqual(outcome("SOLEIL-KEY present"), .alreadyPresent)
        guard case .failed(let detail) = outcome("SOLEIL-KEY denied C:\\ProgramData\\ssh\\administrators_authorized_keys") else {
            return XCTFail("denied should fail")
        }
        XCTAssertTrue(detail.contains("administrators_authorized_keys"))
        XCTAssertEqual(SSHKeySetup.verifyArguments(for: SSHTunnelOptions(host: "h"), keyPath: "/k",
                                                   remoteCommand: "exit 0").suffix(3), ["--", "h", "exit 0"])
    }
}
