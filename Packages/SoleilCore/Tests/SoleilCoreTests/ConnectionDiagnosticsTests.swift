import XCTest
@testable import SoleilCore

final class ConnectionDiagnosticsTests: XCTestCase {
    private actor Record {
        var probes: [String] = []
        var rows: [ConnectionDiagnosticStep.ID: ConnectionDiagnosticStep] = [:]
        func probe(_ host: String, _ port: Int, _ rdp: Bool) { probes.append("\(host):\(port)\(rdp ? " rdp" : "")") }
        func add(_ row: ConnectionDiagnosticStep) { rows[row.id] = row }
    }

    @MainActor
    func testOnlyTheExplicitEndpointIsProbedAndPrivacyFailureIsVisible() async throws {
        let record = Record()
        let profile = ConnectionProfile(host: "chosen.example", port: 3389,
                                        tunnel: SSHTunnelOptions(host: "unrelated.example"))
        let services = ConnectionDiagnostics.Services(local: { .init(available: true, interface: "en0") },
            resolve: { host in host == "chosen.example" ? ["192.0.2.100"] : [] },
            probe: { host, port, rdp in
                await record.probe(host, port, rdp)
                return .localNetworkDenied
            }, ssh: { _ in nil })
        await ConnectionDiagnostics.run(profile: profile, controlPath: nil, services: services) { await record.add($0) }
        let rows = await record.rows
        let probes = await record.probes
        // A direct route asks the RDP server itself.
        XCTAssertEqual(probes, ["chosen.example:3389 rdp"])
        XCTAssertEqual(rows.count, ConnectionDiagnosticStep.ID.allCases.count)
        XCTAssertTrue(rows[.localNetwork]?.localNetworkDenied == true)
        XCTAssertEqual(rows[.dns]?.detail, "192.0.2.100")
        XCTAssertEqual(rows[.route]?.status, .failed)
        XCTAssertEqual(rows[.certificate]?.status, .skipped)
    }

    @MainActor
    func testDirectRouteFailsWhenNoRDPServerAnswers() async {
        let record = Record()
        let profile = ConnectionProfile(host: "192.0.2.10")
        let services = ConnectionDiagnostics.Services(local: { nil }, resolve: { _ in [] },
            probe: { _, _, _ in .refused }, ssh: { _ in nil })
        await ConnectionDiagnostics.run(profile: profile, controlPath: nil, services: services) { await record.add($0) }
        let rows = await record.rows
        XCTAssertEqual(rows[.route]?.status, .failed)
        XCTAssertEqual(rows[.port]?.status, .failed)
        XCTAssertTrue(rows[.route]?.detail.contains("没有远程桌面应答") == true)
    }

    @MainActor
    func testJumpRouteSkipsDirectProbeAndPasswordLoginWithoutMaster() async {
        let record = Record()
        let profile = ConnectionProfile(host: "rdp.example", tunnel: SSHTunnelOptions(enabled: true, host: "ssh.example",
            authentication: .password, jumpHosts: "jump.example"))
        let services = ConnectionDiagnostics.Services(local: { nil }, resolve: { _ in [] },
            probe: { host, port, rdp in
                await record.probe(host, port, rdp)
                return .reachable(latencyMilliseconds: 1)
            }, ssh: { _ in nil })
        await ConnectionDiagnostics.run(profile: profile, controlPath: nil, services: services) { await record.add($0) }
        let rows = await record.rows
        let probes = await record.probes
        XCTAssertTrue(probes.isEmpty)
        XCTAssertEqual(rows[.dns]?.status, .skipped)
        XCTAssertEqual(rows[.sshLogin]?.status, .skipped)
        XCTAssertEqual(rows[.forwardedRDP]?.status, .skipped)
    }

    func testSSHArgumentsNeverOfferPasswordOrWriteHostTrustAndPinControlMaster() throws {
        var profile = ConnectionProfile(host: "rdp.example", port: 3390,
            tunnel: SSHTunnelOptions(enabled: true, host: "ssh.example", authentication: .password))
        XCTAssertNil(ConnectionDiagnostics.sshArguments(profile: profile, controlPath: nil))
        let args = try XCTUnwrap(ConnectionDiagnostics.sshArguments(profile: profile, controlPath: "/tmp/control"))
        XCTAssertTrue(args.controlMaster)
        XCTAssertTrue(args.login.contains("check"))
        XCTAssertTrue(args.login.contains("StrictHostKeyChecking=yes"))
        XCTAssertTrue(args.login.contains("UpdateHostKeys=no"))
        XCTAssertTrue(args.login.contains("PasswordAuthentication=no"))
        XCTAssertTrue(args.login.contains("KbdInteractiveAuthentication=no"))
        XCTAssertTrue(args.login.contains("ProxyCommand=/usr/bin/false"))
        XCTAssertTrue(args.forwardedRDP?.last?.contains("rdp.example") == true)
        XCTAssertTrue(args.forwardedRDP?.last?.contains("3390") == true)
        profile.host = "rdp.example;printf unsafe"
        XCTAssertNil(ConnectionDiagnostics.sshArguments(profile: profile, controlPath: "/tmp/control")?.forwardedRDP)
    }
}
