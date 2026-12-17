import Foundation
import XCTest
@testable import SoleilCore

final class ClipTransferTests: XCTestCase {
    private let session = UUID()

    func testParsesClipTransferEvents() {
        XCTAssertEqual(
            FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"clip-transfer","job":3,"state":"running","bytes":1048576,"total":3145733,"name":"报告 \"终稿\".pdf"}"#),
            .clipTransfer(ClipTransfer(job: 3, state: .running, bytes: 1_048_576, total: 3_145_733, name: "报告 \"终稿\".pdf")))
        XCTAssertEqual(
            FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"clip-transfer","job":3,"state":"cancelled","bytes":0,"total":0,"name":""}"#),
            .clipTransfer(ClipTransfer(job: 3, state: .cancelled, bytes: 0, total: 0, name: "")))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"clip-transfer","job":0,"state":"running","bytes":0,"total":0,"name":"a"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"clip-transfer","job":1,"state":"paused","bytes":0,"total":0,"name":"a"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"clip-transfer","job":4294967296,"state":"done","bytes":0,"total":0,"name":"a"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"clip-transfer","job":1,"state":"done","total":0,"name":"a"}"#))
        // File names stay out of the session log
        XCTAssertTrue(EngineEvent.clipTransfer(ClipTransfer(job: 1, state: .done, bytes: 0, total: 0, name: "a")).isLiveOnly)
    }

    func testEncodesCancel() throws {
        let data = try JSONEncoder().encode(EngineControlRequest(id: 9, command: .cancelClipTransfer(job: 4)))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(object["cmd"] as? String, "cancel-clip-transfer")
        XCTAssertEqual(object["job"] as? Int, 4)
        XCTAssertEqual(object["id"] as? Int, 9)
    }

    private func transfer(_ job: UInt32, _ state: ClipTransfer.State, _ bytes: UInt64 = 0, total: UInt64 = 100) -> ClipTransfer {
        ClipTransfer(job: job, state: state, bytes: bytes, total: total, name: "a.bin")
    }

    func testQuickPasteNeverShows() {
        var tracker = ClipPasteTracker()
        let start = Date(timeIntervalSinceReferenceDate: 1000)
        tracker.consume(transfer(1, .running), session: session, sessionName: "PC", now: start)
        XCTAssertTrue(tracker.visible(now: start.addingTimeInterval(0.2)).isEmpty)
        tracker.consume(transfer(1, .done, 100), session: session, sessionName: "PC", now: start.addingTimeInterval(0.3))
        XCTAssertTrue(tracker.visible(now: start.addingTimeInterval(0.6)).isEmpty)
        tracker.prune(now: start.addingTimeInterval(10))
        XCTAssertTrue(tracker.isEmpty)
    }

    func testLongPasteShowsProgressThenLingers() throws {
        var tracker = ClipPasteTracker()
        let start = Date(timeIntervalSinceReferenceDate: 1000)
        tracker.consume(transfer(2, .running), session: session, sessionName: "PC", now: start)
        tracker.consume(transfer(2, .running, 40), session: session, sessionName: "PC", now: start.addingTimeInterval(1))
        let shown = try XCTUnwrap(tracker.visible(now: start.addingTimeInterval(1)).first)
        XCTAssertEqual(shown.fraction, 0.4)
        XCTAssertEqual(shown.sessionName, "PC")
        // Progress never goes back
        tracker.consume(transfer(2, .running, 30), session: session, sessionName: "PC", now: start.addingTimeInterval(1.1))
        XCTAssertEqual(tracker.items.first?.bytes, 40)
        tracker.consume(transfer(2, .done, 100), session: session, sessionName: "PC", now: start.addingTimeInterval(2))
        XCTAssertEqual(tracker.visible(now: start.addingTimeInterval(3)).first?.state, .done)
        XCTAssertTrue(tracker.visible(now: start.addingTimeInterval(4.1)).isEmpty)
        // An end is final
        tracker.consume(transfer(2, .running, 50), session: session, sessionName: "PC", now: start.addingTimeInterval(2.5))
        XCTAssertEqual(tracker.items.first?.state, .done)
    }

    func testFailuresAlwaysShowAndStrayEndsAreIgnored() {
        var tracker = ClipPasteTracker()
        let start = Date(timeIntervalSinceReferenceDate: 1000)
        tracker.consume(transfer(5, .done), session: session, sessionName: "PC", now: start)
        XCTAssertTrue(tracker.isEmpty)
        tracker.consume(transfer(6, .running), session: session, sessionName: "PC", now: start)
        tracker.consume(transfer(6, .failed, 10), session: session, sessionName: "PC", now: start.addingTimeInterval(0.1))
        XCTAssertEqual(tracker.visible(now: start.addingTimeInterval(0.2)).first?.state, .failed)
        XCTAssertTrue(tracker.visible(now: start.addingTimeInterval(6.2)).isEmpty)
    }

    func testEndedSessionFailsItsRunningPastes() {
        var tracker = ClipPasteTracker()
        let other = UUID()
        let start = Date(timeIntervalSinceReferenceDate: 1000)
        tracker.consume(transfer(1, .running), session: session, sessionName: "PC", now: start)
        tracker.consume(transfer(1, .running), session: other, sessionName: "Mac", now: start)
        tracker.sessionEnded(session, now: start.addingTimeInterval(1))
        let states = Dictionary(uniqueKeysWithValues: tracker.items.map { ($0.session, $0.state) })
        XCTAssertEqual(states[session], .failed)
        XCTAssertEqual(states[other], .running)
        // Same job number in two sessions are two pastes
        XCTAssertEqual(tracker.visible(now: start.addingTimeInterval(1)).count, 2)
    }

    func testUnknownTotalHasNoFraction() {
        var tracker = ClipPasteTracker()
        tracker.consume(transfer(1, .running, 5, total: 0), session: session, sessionName: "PC", now: Date())
        XCTAssertNil(tracker.items.first?.fraction)
    }

    func testAReplacementEngineOfTheSameDeviceKeepsItsOwnJobOne() {
        // The same device reconnects with a new engine: both number their first paste 1.
        var tracker = ClipPasteTracker()
        let oldEngine = UUID(), newEngine = UUID()
        let start = Date(timeIntervalSinceReferenceDate: 1000)
        tracker.consume(transfer(1, .running), session: oldEngine, sessionName: "PC", now: start)
        tracker.sessionEnded(oldEngine, now: start.addingTimeInterval(1))
        tracker.consume(transfer(1, .running), session: newEngine, sessionName: "PC", now: start.addingTimeInterval(2))
        // A late report from the old engine changes nothing of the new paste.
        tracker.consume(transfer(1, .cancelled), session: oldEngine, sessionName: "PC", now: start.addingTimeInterval(3))
        let byEngine = Dictionary(uniqueKeysWithValues: tracker.items.map { ($0.session, $0.state) })
        XCTAssertEqual(byEngine[oldEngine], .failed)
        XCTAssertEqual(byEngine[newEngine], .running)
    }
}
