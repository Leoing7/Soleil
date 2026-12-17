import XCTest
@testable import SoleilCore

final class PingProbeTests: XCTestCase {
    func testParsesTheRoundTrip() {
        let output = """
        PING 180.160.55.18 (180.160.55.18): 56 data bytes

        --- 180.160.55.18 ping statistics ---
        1 packets transmitted, 1 packets received, 0.0% packet loss
        round-trip min/avg/max/stddev = 5.388/5.388/5.388/0.000 ms
        """
        XCTAssertEqual(PingProbe.parse(output), 5.388)
        XCTAssertNil(PingProbe.parse("1 packets transmitted, 0 packets received, 100.0% packet loss"))
    }

    func testOnePacketWithATimeout() {
        XCTAssertEqual(PingProbe.arguments(host: "example.net", timeout: .seconds(2)),
                       ["-n", "-q", "-c", "1", "-W", "2000", "example.net"])
    }
}
