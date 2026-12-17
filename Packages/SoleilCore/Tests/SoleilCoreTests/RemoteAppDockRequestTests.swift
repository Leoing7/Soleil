import Foundation
import XCTest
@testable import SoleilCore

final class RemoteAppDockRequestTests: XCTestCase {
    func testActivationRejectsWrongForegroundExpiredAndPreviouslySupersededRequests() {
        let start: UInt64 = 1_000_000_000
        let now = start + 200_000_000
        XCTAssertEqual(RemoteAppDockRequest.activationDeadline(sent: start, now: now, after: 0,
                                                              requestingPID: 12, activePID: 12), 2_000_000_000)
        XCTAssertNil(RemoteAppDockRequest.activationDeadline(sent: start, now: now, after: 0,
                                                            requestingPID: 12, activePID: 13))
        XCTAssertNil(RemoteAppDockRequest.activationDeadline(sent: start, now: 2_000_000_000, after: 0,
                                                            requestingPID: 12, activePID: 12))
        XCTAssertNil(RemoteAppDockRequest.activationDeadline(sent: start, now: now, after: start + 1,
                                                            requestingPID: 12, activePID: 12))
        XCTAssertNil(RemoteAppDockRequest.activationDeadline(sent: now + 1, now: now, after: 0,
                                                            requestingPID: 12, activePID: 12))
    }

    func testLaunchURLAcceptsOnlySavedIdentifierPair() throws {
        let profile = UUID()
        let program = UUID()
        let base = "soleil://remoteapp/\(profile)/\(program)"
        let request = RemoteAppDockRequest.Launch(url: try XCTUnwrap(URL(string: base)))
        XCTAssertEqual(request?.profileID, profile)
        XCTAssertEqual(request?.programID, program)
        for invalid in [base + "/", base + "?extra=1", base + "#extra", base + "/other",
                        "soleil://remoteapp//\(profile)/\(program)", "soleil://remoteapp/\(profile)/name"] {
            XCTAssertNil(RemoteAppDockRequest.Launch(url: try XCTUnwrap(URL(string: invalid))))
        }
    }
}
