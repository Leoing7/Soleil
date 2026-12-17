import XCTest
@testable import SoleilCore

final class LocalForwardPeerTests: XCTestCase {
    func testParsesTheListeningProcess() {
        let output = "p22939\ncssh-deck-core\nf23\n"
        XCTAssertEqual(LocalForwardPeer.parseListener(output)?.pid, 22939)
        XCTAssertEqual(LocalForwardPeer.parseListener(output)?.command, "ssh-deck-core")
        XCTAssertNil(LocalForwardPeer.parseListener(""))
    }

    func testPicksTheFirstRemoteConnection() {
        let output = """
        p22939
        f3
        n127.0.0.1:3389->127.0.0.1:57999
        f22
        n198.18.0.1:61659->180.160.55.18:22
        """
        XCTAssertEqual(LocalForwardPeer.parsePeer(output), .init(host: "180.160.55.18", port: 22))
        XCTAssertEqual(LocalForwardPeer.parsePeer("n[::1]:3389->[::1]:5000\nn[fd00::2]:5001->[2001:db8::1]:2222"),
                       .init(host: "2001:db8::1", port: 2222))
        XCTAssertNil(LocalForwardPeer.parsePeer("n127.0.0.1:3389->127.0.0.1:57999"))
    }

    func testNeverProbesAnRDPPort() {
        let ssh = LocalForwardPeer.Peer(host: "203.0.113.5", port: 22)
        XCTAssertTrue(LocalForwardPeer.isSafeToProbe(command: "ssh", peer: ssh, rdpPort: 3389))
        XCTAssertFalse(LocalForwardPeer.isSafeToProbe(command: "socat", peer: ssh, rdpPort: 3389))
        XCTAssertFalse(LocalForwardPeer.isSafeToProbe(command: "ssh", peer: .init(host: "203.0.113.5", port: 3389),
                                                      rdpPort: 3389))
        XCTAssertFalse(LocalForwardPeer.isSafeToProbe(command: "ssh", peer: .init(host: "203.0.113.5", port: 13389),
                                                      rdpPort: 13389))
    }
}
