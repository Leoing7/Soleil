import XCTest
@testable import SoleilCore

@MainActor
final class SessionProbeTargetTests: XCTestCase {
    func testProtectedDevicesMatchResolvedAddressAndPort() {
        let active = target("desktop.local", resolved: "192.0.2.10")
        let addresses: [String: Set<String>] = ["alias.local": ["192.0.2.10"], "other.local": ["192.0.2.20"]]
        XCTAssertTrue(active.matches(target("alias.local"), addresses: addresses))
        XCTAssertTrue(active.matches(target("192.0.2.10"), addresses: addresses))
        XCTAssertFalse(active.matches(target("alias.local", port: 3390), addresses: addresses))
        XCTAssertFalse(active.matches(target("other.local"), addresses: addresses))
    }

    func testProtectedDevicesMatchSSHHostAndLocalForwardAliases() {
        let forwarded = target("localhost", ssh: "gateway.local")
        XCTAssertTrue(forwarded.matches(target("192.0.2.10", ssh: "GATEWAY.LOCAL.", tunnel: true), addresses: [:]))
        XCTAssertTrue(forwarded.matches(target("localhost", port: 13389, ssh: "gateway.local"), addresses: [:]))
        XCTAssertTrue(forwarded.matches(target("127.0.0.1"), addresses: [:]))
        XCTAssertTrue(forwarded.matches(target("[::1]"), addresses: [:]))
        XCTAssertFalse(forwarded.matches(target("127.0.0.1", port: 3390), addresses: [:]))
        let tunneled = target("127.0.0.1", ssh: "gateway.local", tunnel: true)
        XCTAssertFalse(tunneled.matches(target("127.0.0.1", ssh: "other.local", tunnel: true), addresses: [:]))
    }

    func testPreconnectionProbeSkipsActiveServiceAndDirectRTTRoute() async {
        let noProbe: RouteResolver.Probe = { _, _, _ in
            XCTFail("Opening a second RDP socket could interrupt the session")
            return .refused
        }
        let tunnel = await target("desktop.local", ssh: "gateway.local", tunnel: true)
            .measureBeforeConnecting(tunnelPort: 41001, hasMatchingSession: true, probe: noProbe)
        let loopback = await target("localhost")
            .measureBeforeConnecting(tunnelPort: nil, hasMatchingSession: true, probe: noProbe)
        let direct = await target("192.0.2.10")
            .measureBeforeConnecting(tunnelPort: nil, hasMatchingSession: false, probe: noProbe)
        XCTAssertNil(tunnel)
        XCTAssertNil(loopback)
        XCTAssertNil(direct)
    }

    func testPreconnectionProbeUsesRDPThroughForwardAndStaysOutOfLiveRTT() async {
        let result = await target("desktop.local", ssh: "gateway.local", tunnel: true)
            .measureBeforeConnecting(tunnelPort: 41001, hasMatchingSession: false) { host, port, _ in
                XCTAssertEqual(host, "127.0.0.1")
                XCTAssertEqual(port, 41001)
                return .reachable(latencyMilliseconds: 37)
            }
        XCTAssertEqual(result?.milliseconds, 37)
        var stats = EngineStats(t: 1000)
        stats.loopback = true
        stats.srtt = 1
        var sample = MetricsSample(engine: stats)
        sample.preconnectionLatency = result
        XCTAssertNil(PerformanceMeasurement(sample, previousEngineTime: nil, nominalInterval: 1).values[.rttMs])
        stats.loopback = false
        sample.engine = stats
        XCTAssertEqual(PerformanceMeasurement(sample, previousEngineTime: nil, nominalInterval: 1).values[.rttMs], 1)
    }

    private func target(_ host: String, port: Int = 3389, ssh: String = "", tunnel: Bool = false,
                        resolved: String? = nil) -> SessionProbeTarget {
        let profile = ConnectionProfile(name: "Test", host: host, port: port, username: "user",
                                        tunnel: SSHTunnelOptions(enabled: tunnel, host: ssh))
        return SessionProbeTarget(profile, resolvedAddress: resolved)
    }
}
