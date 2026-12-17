import XCTest
@testable import SoleilCore

final class EngineEnvironmentAndRoundTripTests: XCTestCase {
    func testEngineDropsInheritedProxies() {
        let inherited = SDLFreeRDPEngine.inheritedEnvironment([
            "HOME": "/Users/leo", "HTTPS_PROXY": "http://127.0.0.1:7897", "http_proxy": "x",
            "ALL_PROXY": "socks5://127.0.0.1:7897", "NO_PROXY": "localhost", "DYLD_LIBRARY_PATH": "/tmp",
        ])
        XCTAssertEqual(inherited, ["HOME": "/Users/leo"])
    }

    func testHarmlessEngineLinesAreNotWarnings() {
        let lines = [
            "[01:37:16:463] [54815:fc3d1301] [WARN][com.freerdp.core] - [input_send_fastpath_mouse_event]: skip mouse event 0x0 flags=0x05F4, no horizontal mouse wheel supported",
            "[01:32:33:308] [54815:6c983001] [WARN][com.freerdp.core.rdp] - [log_build_warn][0x104ed0480]: *",
            "[01:32:33:308] [54815:6c983001] [WARN][com.freerdp.codec.nsc.neon] - [nsc_init_neon_int]: TODO: Implement neon optimized version of this function",
            "[01:32:33:308] [54815:6c983001] [ERROR][com.freerdp.crypto] - [extract_string_generic]: ASN1_STRING_to_UTF8() failed for IPADD    : error:00000000:lib(0)::reason(0)",
        ]
        for line in lines { XCTAssertNil(EngineDiagnosticEvent.parse(line), line) }
        let real = "[01:32:33:308] [1:2] [WARN][com.freerdp.core.transport] - [transport_read]: connection reset"
        XCTAssertEqual(EngineDiagnosticEvent.parse(real, time: .distantPast)?.detail, "transport")
    }

    func testPingWinsOverAFakedSocketRoundTrip() {
        var engine = EngineStats(t: 1000)
        engine.srtt = 1
        XCTAssertEqual(PerformanceMeasurement.roundTrip(engine: engine, probe: 6), 6)
        engine.srtt = 18
        XCTAssertEqual(PerformanceMeasurement.roundTrip(engine: engine, probe: 15), 18)
        XCTAssertEqual(PerformanceMeasurement.roundTrip(engine: engine, probe: nil), 18)
        engine.loopback = true
        XCTAssertEqual(PerformanceMeasurement.roundTrip(engine: engine, probe: 7), 7)
        XCTAssertNil(PerformanceMeasurement.roundTrip(engine: engine, probe: nil))
    }

    private func measurement(srtt: Double? = nil, loopback: Bool = false, probe: Double? = nil,
                             source: PathProbeSource? = nil, probeAge: TimeInterval = 0,
                             decoded: UInt64? = nil, presented: UInt64? = nil, presentP95: Double? = nil,
                             at seconds: TimeInterval = 0) -> PerformanceMeasurement {
        let time = Date(timeIntervalSinceReferenceDate: 1_000 + seconds)
        var engine = EngineStats(t: UInt64((1_000 + seconds) * 1_000))
        engine.srtt = srtt
        engine.loopback = loopback
        engine.framesDecoded = decoded
        engine.framesPresented = presented
        if let presentP95 { engine.present = TimingPercentiles(p50: presentP95 / 2, p95: presentP95, max: presentP95) }
        var sample = MetricsSample(time: time, engine: engine)
        if let probe {
            var network = NetworkMetrics(available: true)
            network.probeRttMs = probe
            network.probeSource = source
            network.probeMeasuredAt = time.addingTimeInterval(-probeAge)
            sample.network = network
        }
        return PerformanceMeasurement(sample, previousEngineTime: engine.t - 1_000, nominalInterval: 1)
    }

    func testRoundTripKeepsItsSource() {
        let faked = measurement(srtt: 1, probe: 18, source: .jumpPing, probeAge: 3)
        XCTAssertEqual(faked.values[.rttMs], 18)
        XCTAssertEqual(faked.rttSource, .probe(.jumpPing))
        XCTAssertEqual(faked.roundTripDetail, "到跳板 18 ms · 会话 TCP 1 ms（探测于 3 秒前）")

        let direct = measurement(srtt: 20, probe: 19, source: .hostPing)
        XCTAssertEqual(direct.rttSource, .session)
        XCTAssertEqual(direct.roundTripDetail, "会话 TCP 20 ms · 到主机 19 ms")

        let tunnel = measurement(srtt: 0.2, loopback: true, probe: 9.5, source: .jumpHandshake)
        XCTAssertEqual(tunnel.rttSource, .probe(.jumpHandshake))
        XCTAssertEqual(tunnel.roundTripDetail, "到跳板（TCP 握手） 9.5 ms")

        let archived = measurement(probe: 30)
        XCTAssertEqual(archived.rttSource, .probe(nil))
        XCTAssertEqual(archived.rttSource?.label, "路径探测")
        XCTAssertNil(measurement().rttSource)
    }

    func testOldArchivesDecodeWithoutAProbeSource() throws {
        let network = try JSONDecoder().decode(NetworkMetrics.self,
                                               from: Data(#"{"available":true,"probeRttMs":12}"#.utf8))
        XCTAssertNil(network.probeSource)
    }

    func testStutterHintBlamesTheDisplayOnlyWhenThePictureMoves() {
        let backlog = (0..<6).map { measurement(srtt: 10, decoded: 50, presented: 30, presentP95: 35, at: Double($0)) }
        XCTAssertNotNil(StutterHint.evaluate(backlog))
        // Coalesced frames with quick presents are normal.
        let coalesced = (0..<6).map { measurement(srtt: 10, decoded: 50, presented: 30, presentP95: 6, at: Double($0)) }
        XCTAssertNil(StutterHint.evaluate(coalesced))
        // A still desktop decodes nothing.
        let still = (0..<6).map { measurement(srtt: 10, decoded: 1, presented: 0, presentP95: 40, at: Double($0)) }
        XCTAssertNil(StutterHint.evaluate(still))
    }

    func testStutterHintNamesTheSegmentWhoseLatencyRose() throws {
        var samples = (0..<10).map { measurement(srtt: 0.3, loopback: true, probe: 18, source: .jumpPing, at: Double($0)) }
        XCTAssertNil(StutterHint.evaluate(samples))
        samples += (10..<13).map { measurement(srtt: 0.3, loopback: true, probe: 90, source: .jumpPing, at: Double($0)) }
        let hint = try XCTUnwrap(StutterHint.evaluate(samples))
        XCTAssertTrue(hint.contains("SSH 跳板"), hint)
        XCTAssertTrue(hint.contains("18 ms") && hint.contains("90 ms"), hint)
        // One spike is not a trend.
        samples = (0..<12).map { measurement(srtt: 20, at: Double($0)) } + [measurement(srtt: 200, at: 12)]
        XCTAssertNil(StutterHint.evaluate(samples))
    }
}
