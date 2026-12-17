import XCTest
@testable import SoleilCore

final class ReconnectPolicyTests: XCTestCase {
    func testReopenRequiresAnEstablishedSessionAndANetworkExit() {
        for code in [131, 141, 147] {
            XCTAssertTrue(ReconnectPolicy.canReopen(SessionOutcome(code: code, didConnect: true)))
            XCTAssertFalse(ReconnectPolicy.canReopen(SessionOutcome(code: code)))
            XCTAssertFalse(ReconnectPolicy.canReopen(SessionOutcome(code: code, terminatedByUser: true, didConnect: true)))
            XCTAssertFalse(ReconnectPolicy.canReopen(SessionOutcome(code: code, terminatedBySignal: true, didConnect: true)))
        }
        for code in [0, 1, 2, 11, 132, 143, 145, 154] {
            XCTAssertFalse(ReconnectPolicy.canReopen(SessionOutcome(code: code, didConnect: true)), "\(code)")
        }
    }

    func testOnlyTheFirstUserInitiatedConnectionMayActivateItsWindow() {
        var initial = ReconnectPolicy.WindowActivation()
        XCTAssertTrue(initial.take())
        XCTAssertFalse(initial.take(), "A second connected event can follow renegotiation")
        var reopened = ReconnectPolicy.WindowActivation(automaticallyReopened: true)
        XCTAssertFalse(reopened.take())
    }

    func testHostKeyAndAuthenticationFailuresAreTerminal() {
        for message in ["Permission denied (publickey)", "Too many authentication failures",
                        "REMOTE HOST IDENTIFICATION HAS CHANGED", "Host key verification failed"] {
            XCTAssertFalse(ReconnectPolicy.shouldRestartTunnel(stderr: [message], exitStatus: 255), message)
        }
        XCTAssertTrue(ReconnectPolicy.shouldRestartTunnel(stderr: ["Connection timed out"], exitStatus: 255))
    }

    func testTunnelBackoffIsCapped() {
        XCTAssertEqual((1...8).map(ReconnectPolicy.tunnelBackoff(attempt:)),
                       [1, 2, 4, 8, 15, 30, 30, 30].map { Duration.seconds($0) })
    }

    @MainActor
    func testRetriesFailedSSHProcessesAndStopsOnRejectedPassword() async throws {
        guard let port = SSHTunnel.choosePort(for: UUID()) else { throw XCTSkip("no free loopback port") }
        var waits: [Duration] = []
        var attempts: [Int] = []
        await ReconnectPolicy.restartTunnel(until: ContinuousClock.now + .seconds(20), waitForNetwork: { _ in true },
                                             attempt: { number, _ in
            attempts.append(number)
            let message = number < 3 ? "Connection reset" : "Permission denied"
            let tunnel = SSHTunnel(arguments: ["-c", "printf '%s' '\(message)' >&2; exit 255"],
                                   environment: [:], localPort: port, controlPath: nil,
                                   executableURL: URL(fileURLWithPath: "/bin/sh"))
            do {
                try tunnel.start()
                try await tunnel.waitUntilReady(timeout: .seconds(2))
                XCTFail("fake ssh must exit before listening")
            } catch let SSHTunnelWaitError.exited(status, stderr) {
                return ReconnectPolicy.shouldRestartTunnel(stderr: stderr, exitStatus: status) ? .retry : .stop
            } catch {
                XCTFail("unexpected tunnel error: \(error)")
            }
            tunnel.stop()
            return .stop
        }, sleep: { waits.append($0) })
        XCTAssertEqual(attempts, [1, 2, 3])
        XCTAssertEqual(waits, [.seconds(1), .seconds(2), .seconds(4)])
    }
}
