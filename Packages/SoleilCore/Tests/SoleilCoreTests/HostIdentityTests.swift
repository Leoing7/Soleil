import Foundation
@testable import SoleilCore
import XCTest

final class HostIdentityTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-identity-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func tool(_ path: String, _ arguments: [String]) async throws -> RemoteCommandOutput {
        try await RemoteCommandRunner.run(arguments: arguments, timeout: .seconds(30),
                                          executableURL: URL(fileURLWithPath: path))
    }

    // MARK: RDP certificates

    func testCertificateFileNamesFollowFreeRDP() {
        XCTAssertEqual(RDPCertificateStore.fileName(host: "Mini.local", port: 3389), "mini.local_3389.pem")
        XCTAssertEqual(RDPCertificateStore.fileName(host: "fe80::1", port: 3389), "fe80..1_3389.pem")
        XCTAssertEqual(RDPCertificateStore.fileName(host: "a/b\\c", port: 1), "a_b_c_1.pem")
        XCTAssertEqual(RDPCertificateStore.fileName(host: "127.0.0.1", port: 40123), "127.0.0.1_40123.pem")
    }

    func testReadsStoredCertificateAndForgetsIt() async throws {
        let key = directory.appendingPathComponent("key.pem").path
        let pem = directory.appendingPathComponent(RDPCertificateStore.fileName(host: "Mini.local", port: 3389))
        let made = try await tool("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt",
                                                       "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=soleil-test",
                                                       "-days", "2", "-keyout", key, "-out", pem.path])
        XCTAssertTrue(made.succeeded, made.stderr.joined(separator: "\n"))
        let printed = try await tool("/usr/bin/openssl", ["x509", "-noout", "-fingerprint", "-sha256", "-in", pem.path])
        let expected = try XCTUnwrap(printed.text.split(separator: "=").last)
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let certificate = try XCTUnwrap(RDPCertificateStore.certificate(host: "Mini.local", port: 3389, directory: directory))
        XCTAssertEqual(certificate.fingerprint, expected)
        XCTAssertEqual(certificate.subject, "soleil-test")
        XCTAssertEqual(certificate.issuer, "soleil-test")
        let notAfter = try XCTUnwrap(certificate.notAfter)
        XCTAssertGreaterThan(notAfter, Date())
        XCTAssertLessThan(notAfter, Date().addingTimeInterval(3 * 86400))

        try RDPCertificateStore.forget(host: "mini.local", port: 3389, directory: directory)
        XCTAssertFalse(FileManager.default.fileExists(atPath: pem.path))
        XCTAssertNil(RDPCertificateStore.certificate(host: "Mini.local", port: 3389, directory: directory))
        // Forgetting what is not there is fine.
        XCTAssertNoThrow(try RDPCertificateStore.forget(host: "mini.local", port: 3389, directory: directory))
    }

    func testUnknownAndChangedCertificatesUseTheirActualEngineBranches() {
        let lines = [
            "[12:00:01:000] [123:456] [ERROR][com.freerdp.crypto] - [tls_print_new_certificate_warn]: "
                + "@           WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!        @",
            "[12:00:01:000] [123:456] [ERROR][com.freerdp.crypto] - [tls_print_new_certificate_warn]: "
                + "The host key for 127.0.0.1:40123 has changed",
            "[12:00:01:000] [123:456] [ERROR][com.freerdp.crypto] - [tls_print_new_certificate_warn]: "
                + "The fingerprint for the host key sent by the remote host is AA:bb:01",
        ]
        let certificate = RDPCertificateStore.Change(host: "127.0.0.1", port: 40123, fingerprint: "aa:bb:01")
        XCTAssertEqual(RDPCertificateStore.verificationIssue(inLog: lines), .untrusted(certificate))
        XCTAssertNil(RDPCertificateStore.change(inLog: lines))
        let changed = [
            "[tls_print_certificate_error]: New host key for 127.0.0.1:40123",
            "[tls_print_certificate_error]: The fingerprint for the host key sent by the remote host is AA:bb:01"
        ]
        XCTAssertEqual(RDPCertificateStore.verificationIssue(inLog: changed), .changed(certificate))
        XCTAssertEqual(RDPCertificateStore.change(inLog: changed), certificate)
        XCTAssertTrue(certificate.matchesRecorded("AABB01"))
        XCTAssertFalse(certificate.matchesRecorded("aa:bb:02"))
        XCTAssertNil(RDPCertificateStore.change(inLog: Array(lines.prefix(2))))
        XCTAssertNil(RDPCertificateStore.change(inLog: ["connected"]))
    }

    func testCertificateEndpointsFollowRoutes() {
        var profile = ConnectionProfile()
        profile.host = " mini.local "
        profile.port = 3390
        XCTAssertEqual(RDPCertificateStore.endpoints(for: profile).map { "\($0.host):\($0.port)" }, ["mini.local:3390"])
        profile.tunnel.host = "mini.local"
        profile.tunnel.enabled = true
        let port = SSHTunnelCommand.preferredLocalPort(for: profile.id)
        XCTAssertEqual(RDPCertificateStore.endpoints(for: profile).map { "\($0.host):\($0.port)" }, ["127.0.0.1:\(port)"])
    }

    // MARK: SSH host keys

    func testKnownHostsNames() {
        XCTAssertEqual(KnownHosts.name(host: "mini", port: nil), "mini")
        XCTAssertEqual(KnownHosts.name(host: "mini", port: 22), "mini")
        XCTAssertEqual(KnownHosts.name(host: "mini", port: 2222), "[mini]:2222")
    }

    func testParsesKeygenOutput() {
        let output = """
        # Host [mini]:2222 found: line 3
        [mini]:2222 ED25519 SHA256:abc
        # Host [mini]:2222 found: line 4
        [mini]:2222 ECDSA SHA256:def
        [mini]:2222 ED25519 SHA256:abc
        """
        XCTAssertEqual(KnownHosts.parse(output), [KnownHosts.Key(type: "ED25519", fingerprint: "SHA256:abc"),
                                                   KnownHosts.Key(type: "ECDSA", fingerprint: "SHA256:def")])
        XCTAssertEqual(KnownHosts.parse(""), [])
    }

    func testReadsAndForgetsHostKeysIncludingHashedNames() async throws {
        var lines: [String] = []
        var expected: [KnownHosts.Key] = []
        for (type, name) in [("ed25519", "ED25519"), ("ecdsa", "ECDSA")] {
            let path = directory.appendingPathComponent("host_\(type)").path
            let made = try await tool("/usr/bin/ssh-keygen", ["-q", "-t", type, "-N", "", "-f", path])
            XCTAssertTrue(made.succeeded)
            let publicKey = try String(contentsOfFile: path + ".pub", encoding: .utf8)
                .split(separator: " ").prefix(2).joined(separator: " ")
            lines.append("[127.0.0.1]:2222 " + publicKey)
            let printed = try await tool("/usr/bin/ssh-keygen", ["-l", "-E", "sha256", "-f", path + ".pub"])
            let fingerprint = try XCTUnwrap(printed.text.split(separator: " ").first { $0.hasPrefix("SHA256:") })
            expected.append(KnownHosts.Key(type: name, fingerprint: String(fingerprint)))
        }
        lines.append("other.example " + lines[0].split(separator: " ").dropFirst().joined(separator: " "))
        let file = directory.appendingPathComponent("known_hosts")
        try (lines.joined(separator: "\n") + "\n").write(to: file, atomically: true, encoding: .utf8)
        let hashed = try await tool("/usr/bin/ssh-keygen", ["-H", "-f", file.path])
        XCTAssertTrue(hashed.succeeded)
        XCTAssertFalse(try String(contentsOf: file, encoding: .utf8).contains("127.0.0.1"))

        let keys = await KnownHosts.keys(host: "127.0.0.1", port: 2222, file: file)
        XCTAssertEqual(Set(keys), Set(expected))
        let none = await KnownHosts.keys(host: "127.0.0.1", port: 22, file: file)
        XCTAssertEqual(none, [])
        let unsafe = await KnownHosts.keys(host: "-oProxyCommand=x", port: 22, file: file)
        XCTAssertEqual(unsafe, [])

        try await KnownHosts.forget(host: "127.0.0.1", port: 2222, file: file)
        let after = await KnownHosts.keys(host: "127.0.0.1", port: 2222, file: file)
        XCTAssertEqual(after, [])
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path + ".old"))
        let other = await KnownHosts.keys(host: "other.example", port: nil, file: file)
        XCTAssertEqual(other.count, 1)
    }

    func testFindsOfferedHostKeyInSSHErrors() {
        let lines = [
            "[ssh] @@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "[ssh] @    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
            "[ssh] IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!",
            "[ssh] The fingerprint for the ED25519 key sent by the remote host is",
            "[ssh] SHA256:Zm9vYmFyYmF6cXV4.",
            "[ssh] Host key verification failed.",
        ]
        XCTAssertTrue(KnownHosts.refusedChangedKey(lines))
        XCTAssertEqual(KnownHosts.offeredKey(inStderr: lines),
                       KnownHosts.Key(type: "ED25519", fingerprint: "SHA256:Zm9vYmFyYmF6cXV4"))
        XCTAssertNil(KnownHosts.offeredKey(inStderr: ["[ssh] Permission denied (publickey)."]))
        XCTAssertFalse(KnownHosts.refusedChangedKey(["[ssh] Permission denied (publickey)."]))
    }
}
