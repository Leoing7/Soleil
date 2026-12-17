import XCTest
@testable import SoleilCore

final class DeviceReachabilityTests: XCTestCase {
    func testDirectOnlineReadingKeepsLatencyAndTime() {
        let time = Date(timeIntervalSince1970: 1_234)
        let reading = DeviceReachability(target: .rdp(host: "rdp.local", port: 3389),
                                         state: .measured(.reachable(latencyMilliseconds: 3), at: time))
        XCTAssertTrue(reading.isOnline)
        XCTAssertEqual(reading.latencyMilliseconds, 3)
        XCTAssertEqual(reading.checkedAt, time)
        XCTAssertEqual(reading.target.tcpEndpoint?.host, "rdp.local")
        XCTAssertEqual(reading.target.tcpEndpoint?.port, 3389)
    }

    func testReachableSSHDoesNotImplyRemoteDeviceOnline() {
        let target = ReachabilityTarget.ssh(host: "ssh.local", port: 22)
        let reading = DeviceReachability(target: target, state: .measured(.reachable(latencyMilliseconds: 12), at: Date()))
        XCTAssertFalse(reading.isOnline)
        XCTAssertEqual(reading.latencyMilliseconds, 12)
        XCTAssertTrue(DeviceReachability(target: target, state: .connected).isOnline)
    }

    func testJumpHostOffersNoProbeEndpoint() {
        let state = DeviceReachability(target: .viaJumpHost, state: .unchecked)
        XCTAssertNil(state.target.tcpEndpoint)
        XCTAssertNil(state.latestResult)
        XCTAssertNil(state.latencyMilliseconds)
        XCTAssertNil(state.checkedAt)
        XCTAssertFalse(state.isOnline)
    }
}
