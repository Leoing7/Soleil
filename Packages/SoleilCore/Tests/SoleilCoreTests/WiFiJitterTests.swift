import Foundation
import XCTest
@testable import SoleilCore

final class WiFiJitterTests: XCTestCase {
    private let origin = Date(timeIntervalSinceReferenceDate: 0)

    func testRegularSpikesBecomeFindingWithAWDLEvidence() throws {
        let spikes = Set(stride(from: 10, through: 90, by: 10))
        let samples = directSamples(spikes: spikes)
        let result = try XCTUnwrap(WiFiJitter.detect(in: samples))
        XCTAssertEqual(result.spikes.map(\.time), spikes.sorted().map { origin.addingTimeInterval(Double($0)) })
        XCTAssertTrue(result.awdlActive)
        let findings = DiagnosticsAnalyzer.analyze(records: samples.map(MetricsRecord.sample))
        XCTAssertEqual(findings.first { $0.id == .wifiJitter }?.evidence, result.spikes.map(\.time))
    }

    func testIrregularSpikesAndWiredSamplesDoNotTrigger() {
        let spikes: Set<Int> = [8, 11, 26, 28, 47, 51, 79, 84, 119]
        XCTAssertNil(WiFiJitter.detect(in: directSamples(spikes: spikes)))
        let regular = Set(stride(from: 10, through: 90, by: 10))
        XCTAssertNil(WiFiJitter.detect(in: directSamples(spikes: regular, networkType: "wiredEthernet")))
        XCTAssertNil(WiFiJitter.detect(in: directSamples(spikes: regular, end: 65)))
    }

    func testTunnelUsesEachCompletedProbeOnceInsteadOfLoopbackRTT() throws {
        let samples = (0...105).map { second -> MetricsSample in
            let probeTime = second / 5 * 5
            var network = NetworkMetrics(available: true)
            network.interfaceType = "wifi"
            network.probeIsTunnel = true
            network.probeMeasuredAt = origin.addingTimeInterval(Double(probeTime))
            network.probeRttMs = probeTime >= 30 && probeTime.isMultiple(of: 15) ? 65 : 10
            var stats = EngineStats(t: UInt64(second * 1000))
            stats.loopback = true
            stats.srtt = 0.1
            return MetricsSample(time: origin.addingTimeInterval(Double(second)), engine: stats, network: network)
        }
        let result = try XCTUnwrap(WiFiJitter.detect(in: samples))
        XCTAssertEqual(result.spikes.map(\.time), stride(from: 30, through: 105, by: 15).map {
            origin.addingTimeInterval(Double($0))
        })
        XCTAssertFalse(result.awdlActive)
    }

    private func directSamples(spikes: Set<Int>, networkType: String = "wifi", end: Int = 125) -> [MetricsSample] {
        (0...end).map { second in
            var stats = EngineStats(t: UInt64(second * 1000))
            stats.srtt = spikes.contains(second) ? 55 : 8
            var network = NetworkMetrics(available: true)
            network.interfaceType = networkType
            network.awdlActive = second >= 45
            return MetricsSample(time: origin.addingTimeInterval(Double(second)), engine: stats, network: network)
        }
    }
}
