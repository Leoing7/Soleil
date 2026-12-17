import Darwin
import dnssd
import XCTest
@testable import SoleilCore

@MainActor
final class TCPProbeTests: XCTestCase {
    func testLoopbackHandshakeClosesWithoutSendingData() async throws {
        let (listener, port) = try boundLoopbackSocket()
        defer { close(listener) }
        try check(listen(listener, 1))

        let result = await TCPProbe.probe(host: "127.0.0.1", port: port)
        guard case let .reachable(latency) = result else {
            return XCTFail("Expected a successful handshake, got \(result)")
        }
        XCTAssertTrue(result.isReachable)
        XCTAssertGreaterThanOrEqual(latency, 0)

        let client = accept(listener, nil, nil)
        try check(client)
        defer { close(client) }
        var timeout = timeval(tv_sec: 1, tv_usec: 0)
        try check(setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))))
        var byte: UInt8 = 0
        XCTAssertEqual(recv(client, &byte, 1, 0), 0)
    }

    func testClosedLoopbackPortIsRefused() async throws {
        let (socket, port) = try boundLoopbackSocket()
        try check(close(socket))
        let result = await TCPProbe.probe(host: "127.0.0.1", port: port)
        XCTAssertEqual(result, .refused)
        XCTAssertFalse(result.isReachable)
    }

    func testWaitingHandshakeTimesOut() async throws {
        // A bound socket without listen() silently drops the loopback SYN on macOS.
        let (socket, port) = try boundLoopbackSocket()
        defer { close(socket) }
        let start = ContinuousClock.now
        let result = await TCPProbe.probe(host: "127.0.0.1", port: port, timeout: .milliseconds(250))
        XCTAssertEqual(result, .timedOut)
        XCTAssertLessThan(start.duration(to: .now), .seconds(2))
    }

    func testInvalidEndpointAndExpiredDeadline() async {
        let invalid = await TCPProbe.probe(host: "127.0.0.1", port: 65_536)
        let expired = await TCPProbe.probe(host: "127.0.0.1", port: 3389, timeout: .zero)
        XCTAssertEqual(invalid, .otherError)
        XCTAssertEqual(expired, .timedOut)
    }

    func testCancelledTaskDoesNotStartProbe() async {
        let result = await Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return await TCPProbe.probe(host: "127.0.0.1", port: 3389)
        }.value
        XCTAssertEqual(result, .cancelled)
    }

    func testCancellationEndsWaitingHandshake() async throws {
        let (socket, port) = try boundLoopbackSocket()
        defer { close(socket) }
        let probe = Task { await TCPProbe.probe(host: "127.0.0.1", port: port, timeout: .seconds(10)) }
        try await Task.sleep(for: .milliseconds(50))
        probe.cancel()
        let start = ContinuousClock.now
        let result = await probe.value
        XCTAssertEqual(result, .cancelled)
        XCTAssertLessThan(start.duration(to: .now), .seconds(2))
    }

    func testNetworkErrorCategories() async {
        XCTAssertEqual(TCPProbe.failure(for: .posix(.ENETDOWN), localNetworkDenied: true), .localNetworkDenied)
        XCTAssertEqual(TCPProbe.failure(for: .posix(.ENETDOWN), localNetworkDenied: false), .otherError)
        XCTAssertEqual(TCPProbe.failure(for: .posix(.ETIMEDOUT), localNetworkDenied: false), .timedOut)
        XCTAssertEqual(TCPProbe.failure(for: .dns(Int32(kDNSServiceErr_NoSuchRecord)), localNetworkDenied: false), .hostNotFound)
    }

    private func boundLoopbackSocket() throws -> (descriptor: Int32, port: Int) {
        let descriptor = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        try check(descriptor)

        var address = sockaddr_in()
        let addressSize = socklen_t(MemoryLayout<sockaddr_in>.size)
        address.sin_len = UInt8(addressSize)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        do {
            try withUnsafeMutablePointer(to: &address) { pointer in
                try pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketAddress in
                    try check(Darwin.bind(descriptor, socketAddress, addressSize))
                    var size = addressSize
                    try check(getsockname(descriptor, socketAddress, &size))
                }
            }
        } catch {
            close(descriptor)
            throw error
        }
        return (descriptor, Int(UInt16(bigEndian: address.sin_port)))
    }

    private func check(_ result: Int32) throws {
        if result < 0 { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }
}
