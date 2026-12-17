import Foundation
import XCTest
@testable import SoleilCore

final class PerformanceTimelineTests: XCTestCase, @unchecked Sendable {
    func testMemoryAndTCPCountersConvertToNumericChartValues() {
        var engine = EngineStats(t: 1000)
        engine.retxPackets = 3
        engine.txPackets = 128
        engine.cwnd = 65_536
        let sample = MetricsSample(engine: engine, engineProcess: ProcessMetrics(memoryBytes: 490_685_952),
                                   sshProcess: ProcessMetrics(memoryBytes: 12_582_912))
        let result = PerformanceMeasurement(sample, previousEngineTime: nil, nominalInterval: 1)
        XCTAssertEqual(result.values[.engineMemoryBytes], 490_685_952)
        XCTAssertEqual(result.values[.sshMemoryBytes], 12_582_912)
        XCTAssertEqual(result.values[.retransmits], 3)
        XCTAssertEqual(result.values[.tcpOutboundPackets], 128)
        XCTAssertEqual(result.values[.tcpCongestionWindow], 65_536)
    }

    func testRatesAndChannelVolumesUseTheSelectedMeasurements() throws {
        let start = Date(timeIntervalSince1970: 1_000)
        let event = MetricsRecord.event(MetricsEvent(time: start.addingTimeInterval(0.3), kind: .marker))
        var first = EngineStats(t: 250)
        first.framesPresented = 15
        first.rxBytes = 1_000_000
        first.ch = ["rdpdr": [100, 10]]
        first.srtt = 1
        first.loopback = true
        var network = NetworkMetrics(available: true)
        network.probeRttMs = 37
        let firstPoint = MetricsRecord.sample(MetricsSample(time: start.addingTimeInterval(0.25),
                                                            engine: first, network: network))

        var second = EngineStats(t: 750)
        second.framesPresented = 20
        second.rxBytes = 2_000_000
        second.ch = ["rdpdr": [40, 5], "rdpsnd": [1_000, 50], "other": [12]]
        let secondPoint = MetricsRecord.sample(MetricsSample(time: start.addingTimeInterval(0.75), engine: second))
        let timeline = PerformanceTimeline(records: [secondPoint, event, firstPoint], nominalInterval: 0.25)

        XCTAssertEqual(timeline.measurements.map { $0.values[.presentedFPS] }, [60, 40])
        XCTAssertEqual(timeline.measurements.map { $0.values[.downloadMbps] }, [32, 32])
        XCTAssertEqual(timeline.measurements.first?.values[.rttMs], 37)
        XCTAssertNil(timeline.measurements.last?.values[.rttMs])
        XCTAssertEqual(timeline.events.map(\.kind), [.marker])
        XCTAssertEqual(timeline.measurement(nearest: start.addingTimeInterval(0.4))?.sample.time, firstPoint.time)

        let requested = start.addingTimeInterval(0.5)...start.addingTimeInterval(1)
        let rows = PerformanceTimeline.channels(in: timeline.measurements(in: requested))
        XCTAssertEqual(rows.map(\.id), ["rdpsnd", "rdpdr"])
        XCTAssertEqual(rows.map(\.received), [1_000, 40])
        XCTAssertEqual(rows.map(\.sent), [50, 5])
    }

    func testArchivedSessionCanBeReadFromANewStore() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let log = folder.appendingPathComponent("example.log")
        try Data().write(to: log)
        let reference = MetricsSessionReference(profileID: UUID(), route: .sshTunnel, desktopScalePercent: 150)
        let writer = MetricsStore(directory: folder)
        await writer.start(reference, logFileURL: log)
        let liveLog = await writer.logFileURL(for: reference.id)
        XCTAssertEqual(liveLog?.path, log.path)
        let sampleTime = reference.startedAt.addingTimeInterval(1)
        var engine = EngineStats(t: 1_000)
        engine.framesPresented = 30
        engine.rxBytes = 250_000
        let sample = MetricsRecord.sample(MetricsSample(time: sampleTime, engine: engine))
        await writer.append(sample, to: reference.id)
        await writer.finish(reference.id, endedAt: reference.startedAt.addingTimeInterval(2),
                            reason: MetricsDisconnectReason(outcome: SessionOutcome(code: 145, terminatedByUser: true)))

        let reader = MetricsStore(directory: folder)
        let history = await reader.history(for: reference.profileID)
        XCTAssertEqual(history.map(\.id), [reference.id])
        XCTAssertEqual(history.first?.session.desktopScalePercent, 150)
        XCTAssertEqual(history.first?.statistics[.presentedFPS]?.average, 30)
        let playback = PerformanceTimeline(records: await reader.records(for: reference.id))
        XCTAssertEqual(playback.measurements.first?.values[.downloadMbps], 2)
        let historicalLog = await reader.logFileURL(for: reference.id)
        XCTAssertEqual(historicalLog?.path, log.path)
    }

    func testOlderSessionReferenceCanBeDecodedWithoutScale() throws {
        let legacy = """
        {"id":"CC6B8856-D85C-497F-B79A-5B924F031871","profileID":"48C218A8-9E7F-4DD8-8037-83987FA2745C",
        "startedAt":0,"route":"direct"}
        """
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let decoded = try decoder.decode(MetricsSessionReference.self, from: Data(legacy.utf8))
        XCTAssertNil(decoded.desktopScalePercent)
        XCTAssertFalse(decoded.troubleshooting)
    }

    func testFailureLogMatchesItsSessionAfterAReplacementStarts() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let profileID = UUID()
        let older = MetricsSessionReference(profileID: profileID, route: .direct)
        let newest = MetricsSessionReference(profileID: profileID, route: .sshTunnel)
        let oldLog = folder.appendingPathComponent("older.log")
        let newLog = folder.appendingPathComponent("newest.log")
        let store = MetricsStore(directory: folder)
        await store.start(older, logFileURL: oldLog)
        await store.finish(older.id, reason: MetricsDisconnectReason(outcome: SessionOutcome(code: 147)))
        await store.start(newest, logFileURL: newLog)

        let queuedFailure = await store.session(matchingLog: oldLog, for: profileID)
        let latest = await store.session(matchingLog: newLog, for: profileID)
        let wrongProfile = await store.session(matchingLog: oldLog, for: UUID())
        let wrongFolder = await store.session(
            matchingLog: folder.appendingPathComponent("other").appendingPathComponent("older.log"),
            for: profileID)
        XCTAssertEqual(queuedFailure?.reference.id, older.id)
        XCTAssertEqual(queuedFailure?.summary?.disconnectReason.code, 147)
        XCTAssertEqual(latest?.reference.id, newest.id)
        XCTAssertNil(latest?.summary)
        XCTAssertNil(wrongProfile)
        XCTAssertNil(wrongFolder)
        await store.finish(newest.id, reason: MetricsDisconnectReason(outcome: SessionOutcome(code: 145)))
    }
}
