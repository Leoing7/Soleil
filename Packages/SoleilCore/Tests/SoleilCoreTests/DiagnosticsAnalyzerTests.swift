import XCTest
@testable import SoleilCore

final class DiagnosticsAnalyzerTests: XCTestCase {
    private let time = Date(timeIntervalSince1970: 1_800_000_000)

    func testTimedNetworkChangeTakesPriorityOverEngineExit() {
        var network = NetworkMetrics(available: true)
        network.interfaceName = "en1"
        let reason = MetricsDisconnectReason(outcome: SessionOutcome(code: 141))
        let findings = DiagnosticsAnalyzer.analyze(records: [
            .event(MetricsEvent(time: time.addingTimeInterval(-121), kind: .sleep)),
            .sample(MetricsSample(time: time.addingTimeInterval(-20), network: network)),
            .sample(MetricsSample(time: time.addingTimeInterval(-18), network: NetworkMetrics(available: false))),
        ], disconnectReason: reason, endedAt: time)
        XCTAssertEqual(findings.map(\.id), [.localNetwork, .engineExit])
        XCTAssertEqual(findings.first?.evidence, [time.addingTimeInterval(-18)])
        XCTAssertTrue(findings.first?.detail.contains("en1") == true)
    }

    func testSleepHasObservedEvidenceAndExplicitRangeWins() {
        let events = [
            MetricsRecord.event(MetricsEvent(time: time, kind: .sleep)),
            .event(MetricsEvent(time: time.addingTimeInterval(20), kind: .wake)),
        ]
        XCTAssertEqual(DiagnosticsAnalyzer.analyze(records: events, endedAt: time).first?.severity, .critical)
        XCTAssertEqual(DiagnosticsAnalyzer.analyze(records: events, in: time...time.addingTimeInterval(20)).first?.severity, .warning)
    }

    func testNoResponseNeedsContinuousSilenceRetransmitsAndRisingRTO() {
        var records = (0...5).map { second in
            engine(second) {
                $0.rxBytes = second == 0 ? 1024 : 0
                $0.retxPackets = second == 0 ? 0 : 2
                $0.rto = Double(100 + second * 20)
            }
        }
        XCTAssertTrue(ids(records).contains(.noResponse))
        records.remove(at: 2)
        records.remove(at: 2)
        records.remove(at: 2)
        XCTAssertFalse(ids(records).contains(.noResponse))
        XCTAssertFalse(ids((0...6).map { engine($0) { $0.rxBytes = 0; $0.retxPackets = 4; $0.rto = 100 } }).contains(.noResponse))
    }

    func testDelayUsesP95AndNeverInterpretsTunnelLoopbackAsRemoteLatency() {
        XCTAssertTrue(ids((0...3).map { engine($0) { $0.srtt = 82 } }).contains(.delay))
        XCTAssertTrue(ids([engine(0) { $0.rttvar = 31 }]).contains(.delay))
        XCTAssertFalse(ids([engine(0) { $0.srtt = 100; $0.rttvar = 99; $0.loopback = true }]).contains(.delay))
        var sample = MetricsSample(time: time, network: NetworkMetrics(available: true))
        sample.network?.probeRttMs = 150
        XCTAssertTrue(ids([.sample(sample)]).contains(.delay))
    }

    func testPacketLossRequiresTrafficDenominatorAndIncludesWeakWiFi() {
        var sample = MetricsSample(time: time, engine: EngineStats(t: 1_000), network: NetworkMetrics(available: true))
        sample.network?.interfaceType = "wifi"
        sample.network?.rssiDbm = -76
        sample.engine?.retxPackets = 3
        XCTAssertFalse(ids([.sample(sample)]).contains(.packetLoss))
        sample.engine?.txPackets = 100
        let loss = DiagnosticsAnalyzer.analyze(records: [.sample(sample)]).first { $0.id == .packetLoss }
        XCTAssertTrue(loss?.detail.contains("-76 dBm") == true)
    }

    func testBandwidthNeedsKnownCapacityAndConcurrentFrameDrop() {
        let samples = (0...5).map { second in
            engine(second) {
                $0.rxBytes = second < 3 ? 500_000 : 1_250_000
                $0.framesPresented = second < 3 ? 40 : 20
            }
        }
        XCTAssertFalse(ids(samples).contains(.bandwidth))
        XCTAssertTrue(DiagnosticsAnalyzer.analyze(records: samples, bandwidthLimitMbps: 10).contains { $0.id == .bandwidth })
        XCTAssertFalse(DiagnosticsAnalyzer.analyze(records: samples, bandwidthLimitMbps: 50).contains { $0.id == .bandwidth })
    }

    func testDecodeReportsMeasuredSlowFramesOrH264Software() {
        let slow = engine(0) { $0.framesDecoded = 10; $0.decode = TimingPercentiles(p50: 10, p95: 42, max: 50) }
        XCTAssertTrue(ids([slow]).contains(.decode))
        let software = engine(0) { $0.framesDecoded = 10; $0.cmds = ["avc420": 10]; $0.hwDecode = false }
        XCTAssertTrue(ids([software]).contains(.decode))
        XCTAssertFalse(ids([engine(0) { $0.framesDecoded = 10; $0.cmds = ["rfx": 10]; $0.hwDecode = false }]).contains(.decode))
    }

    func testRenderNeedsBothCountersAndCountsSubstantialGap() {
        XCTAssertTrue(ids([engine(0) { $0.framesDecoded = 20; $0.framesPresented = 10 }]).contains(.render))
        XCTAssertFalse(ids([engine(0) { $0.framesDecoded = 20 }]).contains(.render))
        XCTAssertFalse(ids([engine(0) { $0.framesDecoded = 1; $0.framesPresented = 0 }]).contains(.render))
    }

    func testThermalAndLowPowerFindingsDescribeObservedStates() {
        let hot = MetricsSample(time: time, thermal: DiagnosticsThresholds.seriousThermal)
        let low = MetricsSample(time: time, lowPowerMode: true)
        XCTAssertEqual(DiagnosticsAnalyzer.analyze(records: [.sample(hot)]).first?.severity, .warning)
        XCTAssertEqual(DiagnosticsAnalyzer.analyze(records: [.sample(low)]).first?.severity, .note)
    }

    func testRemoteHostOrServiceCPUCanTriggerRemoteLoad() {
        let host = MetricsSample(time: time, remote: RemoteLoadMetrics(cpuPercent: 94))
        let process = MetricsSample(time: time, remote: RemoteLoadMetrics(service: ProcessMetrics(cpuPercent: 102)))
        XCTAssertEqual(ids([.sample(host)]), [.remoteLoad])
        XCTAssertEqual(ids([.sample(process)]), [.remoteLoad])
    }

    func testNamedNonGraphicsChannelDominatesMeasuredTraffic() {
        let transfer = engine(0) { $0.ch = ["rdpdr": [700_000, 10], "rdpgfx": [300_000, 50]] }
        XCTAssertTrue(DiagnosticsAnalyzer.analyze(records: [transfer]).first?.detail.contains("rdpdr") == true)
        XCTAssertFalse(ids([engine(0) { $0.ch = ["rdpgfx": [1_000_000, 0], "rdpdr": [200, 0]] }]).contains(.channelTraffic))
    }

    func testTunnelMayUseRestartCPUOrTypedSSHFailureEvidence() {
        let restart = MetricsRecord.event(MetricsEvent(time: time, kind: .tunnelRestart))
        let highCPU = MetricsRecord.sample(MetricsSample(time: time, sshProcess: ProcessMetrics(cpuPercent: 98)))
        let failure = MetricsRecord.event(MetricsEvent(time: time, kind: .error, detail: "ssh-reset"))
        for record in [restart, highCPU, failure] {
            XCTAssertEqual(ids([record]), [.tunnel])
        }
    }

    func testMissingMetricsDoNotCauseFindingsAndNormalExitIsQuiet() {
        let records = [MetricsRecord.sample(MetricsSample(time: time)),
                       .event(MetricsEvent(time: time, kind: .connected))]
        XCTAssertTrue(DiagnosticsAnalyzer.analyze(records: records,
            disconnectReason: MetricsDisconnectReason(outcome: SessionOutcome(code: 1)), endedAt: time).isEmpty)
        let reason = MetricsDisconnectReason(outcome: SessionOutcome(code: 132, message: "RDP-canary-password"))
        let findings = DiagnosticsAnalyzer.analyze(records: records, disconnectReason: reason, endedAt: time)
        XCTAssertEqual(findings.first?.id, .engineExit)
        XCTAssertFalse(findings.first?.detail.contains("RDP-canary-password") == true)
    }

    private func engine(_ elapsed: Int, _ fields: (inout EngineStats) -> Void) -> MetricsRecord {
        var stats = EngineStats(t: UInt64(elapsed * 1000))
        fields(&stats)
        return .sample(MetricsSample(time: time.addingTimeInterval(Double(elapsed)), engine: stats))
    }

    private func ids(_ records: [MetricsRecord]) -> [DiagnosticFinding.ID] {
        DiagnosticsAnalyzer.analyze(records: records).map(\.id)
    }
}
