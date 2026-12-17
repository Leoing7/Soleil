import Foundation
import XCTest
@testable import SoleilCore

@MainActor
final class MetricsPersistenceTests: XCTestCase {
    func testSessionPruningKeepsTheTunnelLogWithItsSession() throws {
        let manager = FileManager.default
        let directory = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: directory) }
        let names = ["old.log", "old.tunnel.log", "new.log", "new.tunnel.log"]
        for (index, name) in names.enumerated() {
            let path = directory.appendingPathComponent(name)
            try Data("diagnostic placeholder".utf8).write(to: path)
            try manager.setAttributes([.modificationDate: Date(timeIntervalSince1970: Double(index))],
                                      ofItemAtPath: path.path)
        }
        SessionLogs.prune(keeping: 1, in: directory)
        XCTAssertEqual(Set(try manager.contentsOfDirectory(atPath: directory.path)), ["new.log", "new.tunnel.log"])
    }
    func testPersistsRateSummaryAndTimeFilteredRecords() async throws {
        let directory = try makeDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let session = MetricsSessionReference(profileID: UUID(), startedAt: Date(timeIntervalSince1970: 2_000),
                                              route: .sshTunnel, troubleshooting: true)
        let log = directory.appendingPathComponent("test.log")
        let store = MetricsStore(directory: directory)
        await store.start(session, logFileURL: log, nominalInterval: .milliseconds(250))
        var first = EngineStats(t: 250)
        first.framesPresented = 6
        first.rxBytes = 125_000
        first.loopback = true
        first.srtt = 0.1
        var network = NetworkMetrics(available: true)
        network.probeRttMs = 50
        var next = first
        next.t = 500
        next.framesPresented = 12
        var network2 = network
        network2.probeRttMs = 80
        let time = session.startedAt
        let note = await store.append(.sample(MetricsSample(time: time, engine: first, network: network)), to: session.id)
        XCTAssertNil(note)
        let later = time + 60
        let minuteNote = await store.append(.sample(MetricsSample(time: later, engine: next, network: network2)), to: session.id)
        XCTAssertTrue(try XCTUnwrap(minuteNote).contains("48 fps"))
        await store.append(.event(MetricsEvent(time: later, kind: .reconnecting, detail: "1/8/250")), to: session.id)
        let reason = MetricsDisconnectReason(outcome: SessionOutcome(code: 141, tag: "secret-ssh-tag",
                                                                      message: "secret-rdp-message"))
        let finished = await store.finish(session.id, endedAt: time + 65, reason: reason)
        let summary = try XCTUnwrap(finished)
        XCTAssertEqual(summary.reconnectCount, 1)
        XCTAssertEqual(summary.durationSeconds, 65)
        XCTAssertTrue(summary.session.troubleshooting)
        XCTAssertEqual(summary.statistics[.presentedFPS]?.average, 36)
        XCTAssertEqual(summary.statistics[.presentedFPS]?.worst, 24)
        XCTAssertEqual(summary.statistics[.downloadMbps]?.average, 4)
        XCTAssertEqual(summary.statistics[.rttMs]?.worst, 80)
        XCTAssertEqual(summary.statistics[.rttMs]?.sampleCount, 2)
        XCTAssertEqual(summary.disconnectReason.tag, "CONNECT_FAILED")

        let persisted = MetricsStore(directory: directory)
        let summaries = await persisted.history(for: session.profileID)
        let unknown = await persisted.history(for: UUID())
        let history = await persisted.records(for: session.id, in: later...later)
        XCTAssertEqual(summaries, [summary])
        XCTAssertTrue(unknown.isEmpty)
        XCTAssertEqual(history.count, 2)
        let summaryText = try String(contentsOf: directory.appendingPathComponent("test.summary.json"), encoding: .utf8)
        XCTAssertFalse(summaryText.contains("secret"))
        XCTAssertTrue(summaryText.contains("\"presentedFPS\""))
    }

    func testRedactsUntrustedMetadataAndLimitsWarningAndErrorPerMinute() async throws {
        let directory = try makeDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let start = Date(timeIntervalSince1970: 3_000)
        let session = MetricsSessionReference(profileID: UUID(), startedAt: start, route: .direct)
        let store = MetricsStore(directory: directory)
        await store.start(session, logFileURL: nil)
        var engine = EngineStats(t: 1_000)
        engine.cmds = ["secret-ssh": 1, "avc420": 2]
        engine.ch = ["secret-rdp": [1, 2], "rdpdr": [1, 2], "audin": [50]]
        var network = NetworkMetrics(available: true)
        network.interfaceName = "192.168.1.1"
        network.interfaceType = "hidden-ssid"
        await store.append(.sample(MetricsSample(time: start, engine: engine, network: network)), to: session.id)
        for index in 0..<15 {
            await store.append(.event(MetricsEvent(time: start + Double(index), kind: .warning, detail: "secret-warn")),
                               to: session.id)
            await store.append(.event(MetricsEvent(time: start + Double(index), kind: .error, detail: "transport")),
                               to: session.id)
        }
        await store.append(.event(MetricsEvent(time: start + 59, kind: .warning, detail: "engine")), to: session.id)
        await store.append(.event(MetricsEvent(time: start + 60, kind: .warning, detail: "engine")), to: session.id)
        let records = await store.records(for: session.id)
        let events = records.compactMap { record -> MetricsEvent? in
            if case .event(let event) = record { return event }
            return nil
        }
        XCTAssertEqual(events.filter { $0.kind == .warning }.count, 11)
        XCTAssertEqual(events.filter { $0.kind == .error }.count, 10)
        XCTAssertEqual(events.last?.detail, "engine")
        let raw = try String(contentsOf: directory.appendingPathComponent(session.id.uuidString + ".metrics.jsonl"),
                             encoding: .utf8)
        for sensitive in ["secret-", "192.168.1.1", "hidden-ssid", "audin"] { XCTAssertFalse(raw.contains(sensitive)) }
        for allowed in ["avc420", "rdpdr", "transport"] { XCTAssertTrue(raw.contains(allowed)) }
    }

    func testRetentionRemovesExpiredOrOverBudgetGroupsAndPreservesActiveFiles() async throws {
        let directory = try makeDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let now = Date()
        let expired = now - 31 * 24 * 60 * 60
        func file(_ name: String, at date: Date) throws -> URL {
            let url = directory.appendingPathComponent(name)
            try Data(repeating: 1, count: 500).write(to: url)
            try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
            return url
        }
        let expiredMetrics = try file("old.metrics.jsonl", at: expired)
        let expiredSummary = try file("old.summary.json", at: expired)
        let expiredLog = try file("old.log", at: expired)
        let budgetMetrics = try file("budget.metrics.jsonl", at: now - 5)
        let budgetSummary = try file("budget.summary.json", at: now - 5)
        let newest = try file("new.metrics.jsonl", at: now)
        let store = MetricsStore(directory: directory)
        let active = MetricsSessionReference(profileID: UUID(), route: .direct)
        let activeMetrics = directory.appendingPathComponent("live.metrics.jsonl")
        await store.start(active, logFileURL: directory.appendingPathComponent("live.log"))
        try FileManager.default.setAttributes([.modificationDate: expired], ofItemAtPath: activeMetrics.path)
        await store.prune(now: now, maximumBytes: 900)
        for deleted in [expiredMetrics, expiredSummary, budgetMetrics, budgetSummary] {
            XCTAssertFalse(FileManager.default.fileExists(atPath: deleted.path))
        }
        for kept in [expiredLog, newest, activeMetrics] {
            XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path))
        }
    }

    func testSessionLogNamesStayDistinctForSameProfileAndTime() async {
        let time = Date(timeIntervalSince1970: 0)
        let first = SessionLogs.newLogFileURL(profileName: "client", date: time)
        let second = SessionLogs.newLogFileURL(profileName: "client", date: time)
        XCTAssertNotEqual(first, second)
    }

    func testSessionReferenceDefaultsOlderSummaryToNormalSampling() async throws {
        let session = MetricsSessionReference(profileID: UUID(), route: .direct, troubleshooting: true)
        let bytes = try JSONEncoder().encode(session)
        var legacy = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        legacy.removeValue(forKey: "troubleshooting")
        let restored = try JSONDecoder().decode(
            MetricsSessionReference.self, from: JSONSerialization.data(withJSONObject: legacy))
        XCTAssertEqual(restored.id, session.id)
        XCTAssertFalse(restored.troubleshooting)
    }

    private func makeDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
}
