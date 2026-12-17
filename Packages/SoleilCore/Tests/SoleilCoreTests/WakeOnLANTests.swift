import Darwin
import XCTest
@testable import SoleilCore

final class WakeOnLANTests: XCTestCase {
    @MainActor
    func testManualWakePollReportsRDPReplyAndSkipsJumpHost() async {
        let endpoint = ReachabilityTarget.rdp(host: "desktop.local", port: 3389)
        let online = await WakeOnLAN.pollForReply(endpoint, until: .now + .seconds(2)) { target, timeout in
            XCTAssertEqual(target, endpoint)
            XCTAssertGreaterThan(timeout, .zero)
            return .reachable(latencyMilliseconds: 24)
        }
        XCTAssertTrue(online)
        let skipped = await WakeOnLAN.pollForReply(.viaJumpHost, until: .now + .seconds(2)) { _, _ in
            XCTFail("A manual wake must not probe an SSH jump route directly")
            return .refused
        }
        XCTAssertFalse(skipped)
    }

    func testMagicPacketHasSixSyncBytesAndSixteenCopiesOfTheMAC() throws {
        let mac = try XCTUnwrap(MACAddress(parsing: "02:01:a0:bc:de:0f"))
        let packet = MagicPacket.data(for: mac)
        XCTAssertEqual(packet.count, 102)
        XCTAssertEqual(packet.prefix(6), Data(repeating: 0xff, count: 6))
        let expectedMAC = Data([0x02, 0x01, 0xa0, 0xbc, 0xde, 0x0f])
        for start in stride(from: 6, to: 102, by: 6) {
            XCTAssertEqual(packet[start..<(start + 6)], expectedMAC)
        }
    }

    func testARPUsesTheMatchingIPv4EntryAndPadsOctets() throws {
        let ip = try XCTUnwrap(IPv4Address(parsing: "192.0.2.20"))
        let output = """
        ? (192.0.2.21) at 02:12:34:56:78:90 on en0 ifscope [ethernet]
        ? (192.0.2.20) at (incomplete) on en0 ifscope [ethernet]
        host.example (192.0.2.20) at 2:1:a0:bc:de:f on en1 ifscope [ethernet]
        """
        XCTAssertEqual(ARPTable.parse(output, for: ip)?.description, "02:01:a0:bc:de:0f")
        XCTAssertNil(ARPTable.parse("? (192.0.2.20) at (incomplete) on en0 ifscope [ethernet]", for: ip))
        XCTAssertNil(ARPTable.parse("? (192.0.2.20) at 0:0:0:0:0:0 on en0 ifscope [ethernet]", for: ip))
        XCTAssertNil(ARPTable.parse("? (192.0.2.20) at 2:1:a0:bc:de:g on en0 ifscope [ethernet]", for: ip))
        XCTAssertNil(ARPTable.parse("? (192.0.2.21) at 02:12:34:56:78:90 on en0 ifscope [ethernet]", for: ip))
    }

    func testARPCommandDistinguishesCacheMissFromReadFailure() throws {
        let ip = try XCTUnwrap(IPv4Address(parsing: "192.0.2.20"))
        XCTAssertEqual(try ARPTable.result(from: "? (192.0.2.20) at 2:1:a0:bc:de:f on en1\n",
                                           for: ip, status: 0, exited: true)?.description, "02:01:a0:bc:de:0f")
        XCTAssertNil(try ARPTable.result(from: "192.0.2.20 (192.0.2.20) -- no entry\n", for: ip, status: 1, exited: true))
        XCTAssertThrowsError(try ARPTable.result(from: "arp: route-sysctl-estimate: Operation not permitted\n",
                                                 for: ip, status: 1, exited: true)) {
            XCTAssertEqual($0 as? WakeError, .arpUnavailable)
        }
        XCTAssertThrowsError(try ARPTable.result(from: "", for: ip, status: SIGTERM, exited: false)) {
            XCTAssertEqual($0 as? WakeError, .arpUnavailable)
        }
    }

    func testDirectedBroadcastAndEligiblePeersUseTheSubnetMask() throws {
        let address = try XCTUnwrap(IPv4Address(parsing: "192.0.2.130"))
        let mask = try XCTUnwrap(IPv4Address(parsing: "255.255.255.192"))
        let subnet = LocalIPv4Subnet(address: address, netmask: mask, interfaceIndex: 4)
        XCTAssertEqual(subnet.broadcast?.description, "192.0.2.191")
        XCTAssertTrue(subnet.containsPeer(try XCTUnwrap(IPv4Address(parsing: "192.0.2.190"))))
        for ip in ["192.0.2.128", "192.0.2.130", "192.0.2.191", "192.0.2.193"] {
            XCTAssertFalse(subnet.containsPeer(try XCTUnwrap(IPv4Address(parsing: ip))), ip)
        }
        let pointToPointMask = try XCTUnwrap(IPv4Address(parsing: "255.255.255.254"))
        XCTAssertNil(LocalIPv4Subnet(address: address, netmask: pointToPointMask, interfaceIndex: 4).broadcast)
        XCTAssertFalse(ARPTable.canLookup(host: "127.0.0.1"))
        XCTAssertFalse(ARPTable.canLookup(host: "host.example"))
    }

    func testDefaultBroadcastIncludesEachInterfaceEvenWithOverlappingSubnets() throws {
        let address = try XCTUnwrap(IPv4Address(parsing: "192.0.2.20"))
        let alias = try XCTUnwrap(IPv4Address(parsing: "192.0.2.30"))
        let mask = try XCTUnwrap(IPv4Address(parsing: "255.255.255.0"))
        let directed = try XCTUnwrap(IPv4Address(parsing: "192.0.2.255"))
        let subnets = [
            LocalIPv4Subnet(address: address, netmask: mask, interfaceIndex: 4),
            LocalIPv4Subnet(address: alias, netmask: mask, interfaceIndex: 4),
            LocalIPv4Subnet(address: alias, netmask: mask, interfaceIndex: 6),
        ]
        XCTAssertEqual(WakeOnLAN.destinations(for: .limitedBroadcast, subnets: subnets), [
            WakeDestination(address: .limitedBroadcast, interfaceIndex: 0),
            WakeDestination(address: directed, interfaceIndex: 4),
            WakeDestination(address: directed, interfaceIndex: 6),
        ])
        XCTAssertEqual(WakeOnLAN.destinations(for: directed, subnets: subnets),
                       [WakeDestination(address: directed, interfaceIndex: 0)])
    }

    func testDarwinCompactNetmaskTreatsOmittedBytesAsZero() {
        var mask = sockaddr_in()
        mask.sin_family = sa_family_t(AF_INET)
        mask.sin_len = 7  // Four bytes before sin_addr and three significant mask bytes.
        mask.sin_addr.s_addr = inet_addr("255.255.255.255")
        let parsed = withUnsafePointer(to: &mask) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { IPv4Address(socketAddress: $0) }
        }
        XCTAssertEqual(parsed?.description, "255.255.255.0")
    }

    func testWakeValidationBlocksInvalidProfilesAndKeepsWakeOptional() {
        var profile = ConnectionProfile(name: "Desk", host: "192.0.2.20", username: "leo")
        XCTAssertTrue(profile.isValid)
        profile.wake.wakeBeforeConnect = true
        XCTAssertEqual(profile.validationIssues(), [.emptyWakeMAC])
        profile.wake = WakeOptions(mac: "gh:00:00:00:00:01", broadcast: "broadcast.example", port: 0,
                                   waitSeconds: WakeOptions.waitRange.lowerBound - 1)
        XCTAssertEqual(profile.validationIssues(), [.invalidWakeMAC, .invalidWakeBroadcast, .invalidWakePort, .invalidWakeWait])
        profile.wake = WakeOptions(mac: "0200.0000.0001", broadcast: "192.0.2.255", port: 65535,
                                   wakeBeforeConnect: true, waitSeconds: WakeOptions.waitRange.upperBound)
        XCTAssertTrue(profile.isValid)
        profile.wake.broadcast = "192.0.2.255\u{0}junk"
        XCTAssertFalse(profile.isValid)
    }

    @MainActor
    func testSendRequiresMACEvenForManualWake() async {
        do {
            try await WakeOnLAN.send(options: WakeOptions(broadcast: "127.0.0.1"))
            XCTFail("Missing MAC must prevent sending")
        } catch {
            XCTAssertEqual(error as? WakeError, .invalidOptions(.emptyWakeMAC))
        }
    }

    @MainActor
    func testUDPDeliversThreeIdenticalDatagramsToLoopback() async throws {
        let listener = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard listener >= 0 else { return XCTFail("socket: \(errno)") }
        defer { close(listener) }

        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var addressLength = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, addressLength) }
        }
        guard bound == 0 else { return XCTFail("bind: \(errno)") }
        let named = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(listener, $0, &addressLength) }
        }
        guard named == 0 else { return XCTFail("getsockname: \(errno)") }

        let mac = try XCTUnwrap(MACAddress(parsing: "02:01:a0:bc:de:0f"))
        let expected = MagicPacket.data(for: mac)
        try await WakeOnLAN.send(options: WakeOptions(mac: mac.description, broadcast: "127.0.0.1",
                                                      port: Int(UInt16(bigEndian: address.sin_port))))
        var bytes = [UInt8](repeating: 0, count: 128)
        for _ in 0..<3 {
            let count = recv(listener, &bytes, bytes.count, MSG_DONTWAIT)
            guard count >= 0 else { return XCTFail("recv: \(errno)") }
            XCTAssertEqual(Data(bytes.prefix(count)), expected)
        }
        XCTAssertEqual(recv(listener, &bytes, bytes.count, MSG_DONTWAIT), -1)
        XCTAssertEqual(errno, EAGAIN)
    }
}
