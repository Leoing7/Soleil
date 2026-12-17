import Darwin
import Foundation
import XCTest
@testable import SoleilCore

final class RDPProbeTests: XCTestCase {
    /// X.224 connection confirm with RDP_NEG_RSP (TLS), as Windows and ProRDP send it.
    private static let confirm: [UInt8] = [0x03, 0x00, 0x00, 0x13, 0x0E, 0xD0, 0x00, 0x00, 0x12, 0x34, 0x00,
                                           0x02, 0x00, 0x08, 0x00, 0x01, 0x00, 0x00, 0x00]

    func testRDPServerReplyIsReachable() async throws {
        let port = try serve { client in
            guard Self.read(client, count: RDPProbe.connectionRequest.count) == RDPProbe.connectionRequest else { return }
            _ = Self.confirm.withUnsafeBytes { send(client, $0.baseAddress, $0.count, 0) }
            _ = Self.read(client, count: 1)
        }
        let result = await RDPProbe.probe(host: "127.0.0.1", port: port)
        guard case let .reachable(latency) = result else { return XCTFail("Expected a reply, got \(result)") }
        XCTAssertGreaterThanOrEqual(latency, 0)
    }

    /// A forwarder (SSH -L, a TUN proxy) accepts and then closes when its far side is down.
    func testForwarderClosingWithoutReplyIsRefused() async throws {
        let port = try serve { client in _ = Self.read(client, count: RDPProbe.connectionRequest.count) }
        let result = await RDPProbe.probe(host: "127.0.0.1", port: port)
        XCTAssertEqual(result, .refused)
    }

    func testOtherServiceIsNotRDP() async throws {
        let port = try serve { client in
            let banner = Array("SSH-2.0-OpenSSH_9.8\r\n".utf8)
            _ = banner.withUnsafeBytes { send(client, $0.baseAddress, $0.count, 0) }
            _ = Self.read(client, count: 1)
        }
        let result = await RDPProbe.probe(host: "127.0.0.1", port: port)
        XCTAssertEqual(result, .otherError)
    }

    func testSilentServerTimesOut() async throws {
        let port = try serve { client in _ = Self.read(client, count: 64, timeout: 2) }
        let start = ContinuousClock.now
        let result = await RDPProbe.probe(host: "127.0.0.1", port: port, timeout: .milliseconds(300))
        XCTAssertEqual(result, .timedOut)
        XCTAssertLessThan(start.duration(to: .now), .seconds(2))
    }

    func testReplyClassification() {
        XCTAssertEqual(RDPProbe.classify([]), .incomplete)
        XCTAssertEqual(RDPProbe.classify([0x03, 0x00, 0x00]), .incomplete)
        XCTAssertEqual(RDPProbe.classify(Self.confirm), .rdp)
        XCTAssertEqual(RDPProbe.classify(Array(Self.confirm.prefix(6))), .rdp)
        // A disconnect request from a server that refuses the request still means RDP answered.
        XCTAssertEqual(RDPProbe.classify([0x03, 0x00, 0x00, 0x0B, 0x06, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00]), .rdp)
        XCTAssertEqual(RDPProbe.classify(Array("SSH-2.0".utf8)), .notRDP)
        XCTAssertEqual(RDPProbe.classify([0x03, 0x01]), .notRDP)
        XCTAssertEqual(RDPProbe.classify([0x03, 0x00, 0x00, 0x13, 0x0E, 0x10]), .notRDP)
        XCTAssertEqual(RDPProbe.connectionRequest.count, 19)
        XCTAssertEqual(Int(RDPProbe.connectionRequest[3]), RDPProbe.connectionRequest.count)
    }

    func testTargetsProbeTheirOwnWay() async throws {
        let silent = try serve { client in _ = Self.read(client, count: 64, timeout: 2) }
        // An SSH entry only needs the TCP connect; an RDP target waits for the RDP server.
        let ssh = await ReachabilityTarget.ssh(host: "127.0.0.1", port: silent).probe(timeout: .milliseconds(300))
        XCTAssertEqual(ssh?.isReachable, true)
        let rdp = await ReachabilityTarget.rdp(host: "127.0.0.1", port: try serve { client in
            _ = Self.read(client, count: 64, timeout: 2)
        }).probe(timeout: .milliseconds(300))
        XCTAssertEqual(rdp, .timedOut)
        let jump = await ReachabilityTarget.viaJumpHost.probe()
        XCTAssertNil(jump)
    }

    // MARK: - Loopback server

    /// Listens on a free loopback port and hands the first client to `handle`, then closes it.
    private func serve(_ handle: @escaping @Sendable (Int32) -> Void) throws -> Int {
        let descriptor = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        try check(descriptor)
        var address = sockaddr_in()
        let size = socklen_t(MemoryLayout<sockaddr_in>.size)
        address.sin_len = UInt8(size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        do {
            try withUnsafeMutablePointer(to: &address) { pointer in
                try pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketAddress in
                    try check(Darwin.bind(descriptor, socketAddress, size))
                    var length = size
                    try check(getsockname(descriptor, socketAddress, &length))
                }
            }
            try check(listen(descriptor, 1))
        } catch {
            close(descriptor)
            throw error
        }
        DispatchQueue.global().async {
            let client = accept(descriptor, nil, nil)
            close(descriptor)
            guard client >= 0 else { return }
            handle(client)
            close(client)
        }
        return Int(UInt16(bigEndian: address.sin_port))
    }

    private static func read(_ descriptor: Int32, count: Int, timeout: Int = 2) -> [UInt8] {
        var limit = timeval(tv_sec: timeout, tv_usec: 0)
        setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
        var bytes: [UInt8] = []
        var buffer = [UInt8](repeating: 0, count: count)
        while bytes.count < count {
            let received = recv(descriptor, &buffer, count - bytes.count, 0)
            guard received > 0 else { break }
            bytes += buffer.prefix(received)
        }
        return bytes
    }

    private func check(_ result: Int32) throws {
        if result < 0 { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }
}
