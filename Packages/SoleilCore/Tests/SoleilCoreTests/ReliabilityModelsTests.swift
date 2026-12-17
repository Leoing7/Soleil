import XCTest
@testable import SoleilCore

final class ReliabilityModelsTests: XCTestCase {
    func testCommonMACFormatsCanonicalizeToSixOctets() throws {
        for format in ["01:aB:23:Cd:45:eF", "01-aB-23-Cd-45-eF", "01aB.23Cd.45eF", "01aB23Cd45eF"] {
            let address = try XCTUnwrap(MACAddress(parsing: format))
            XCTAssertEqual(address.bytes, [0x01, 0xab, 0x23, 0xcd, 0x45, 0xef])
            XCTAssertEqual(address.description, "01:ab:23:cd:45:ef")
        }
        for invalid in ["01:ab:23:cd:45", "01:ab-23:cd:45:ef", "01.abc23cd.45ef", "01ab23cd45eg"] {
            XCTAssertNil(MACAddress(parsing: invalid), invalid)
        }
    }

    func testReachabilityTargetsFollowTheConnectionRoute() {
        var profile = ConnectionProfile(host: " rdp.local ", port: 13389,
                                        tunnel: SSHTunnelOptions(host: " ssh.local "))
        XCTAssertEqual(ReachabilityTarget.forProfile(profile), .rdp(host: "rdp.local", port: 13389))
        profile.tunnel.enabled = true
        XCTAssertEqual(ReachabilityTarget.forProfile(profile), .ssh(host: "ssh.local", port: 22))
        profile.tunnel.port = 2200
        XCTAssertEqual(ReachabilityTarget.forProfile(profile), .ssh(host: "ssh.local", port: 2200))
        profile.tunnel.jumpHosts = "bastion.local"
        XCTAssertEqual(ReachabilityTarget.forProfile(profile), .viaJumpHost)
    }
}
