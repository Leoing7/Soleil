import Foundation
import XCTest
@testable import SoleilCore

private final class FakeGate: UserPresenceGate, @unchecked Sendable {
    private let lock = NSLock()
    private var answers: [Bool]
    private var reasons: [String] = []

    init(_ answers: [Bool]) { self.answers = answers }

    var calls: [String] { lock.withLock { reasons } }

    func verify(reason: String) async -> Bool {
        lock.withLock {
            reasons.append(reason)
            return answers.isEmpty ? false : answers.removeFirst()
        }
    }
}

@MainActor
final class PasswordUnlockTests: XCTestCase {
    private let start = ContinuousClock.now
    private var offset: Duration = .zero
    private var settings = PasswordUnlock.Settings(isEnabled: true, grace: .fiveMinutes)

    private func unlock(_ gate: FakeGate) -> PasswordUnlock {
        PasswordUnlock(gate: gate, settings: { [unowned self] in self.settings },
                       now: { [unowned self] in self.start + self.offset })
    }

    func testOffNeverAsks() async {
        settings.isEnabled = false
        let gate = FakeGate([])
        let unlock = unlock(gate)
        let id = UUID()
        XCTAssertFalse(unlock.needsVerification(for: id))
        XCTAssertTrue(unlock.mayRead(for: id))
        XCTAssertTrue(unlock.allowsUnattendedRead)
        let allowed = await unlock.verify(for: id, device: "Mac mini")
        XCTAssertTrue(allowed)
        XCTAssertTrue(gate.calls.isEmpty)
    }

    func testOneVerificationLastsForTheGracePeriod() async {
        let gate = FakeGate([true])
        let unlock = unlock(gate)
        let first = UUID(), second = UUID()
        XCTAssertTrue(unlock.needsVerification(for: first))
        XCTAssertFalse(unlock.mayRead(for: first))
        XCTAssertFalse(unlock.allowsUnattendedRead)

        let allowed = await unlock.verify(for: first, device: "Mac mini")
        XCTAssertTrue(allowed)
        XCTAssertEqual(gate.calls, ["使用“Mac mini”保存在钥匙串中的密码"])
        offset = .seconds(299)
        XCTAssertTrue(unlock.mayRead(for: second))
        XCTAssertTrue(unlock.allowsUnattendedRead)
        XCTAssertFalse(unlock.needsVerification(for: second))

        offset = .seconds(301)
        XCTAssertFalse(unlock.allowsUnattendedRead)
        XCTAssertTrue(unlock.needsVerification(for: second))
    }

    func testEveryTimeCoversOneAttemptOnly() async {
        settings.grace = .everyTime
        let gate = FakeGate([true, true])
        let unlock = unlock(gate)
        let id = UUID()
        _ = await unlock.verify(for: id, device: "A")
        // The same attempt reads its RDP and SSH passwords after one prompt.
        XCTAssertTrue(unlock.mayRead(for: id))
        XCTAssertFalse(unlock.needsVerification(for: id))
        // Background work and other devices still ask.
        XCTAssertFalse(unlock.allowsUnattendedRead)
        XCTAssertTrue(unlock.needsVerification(for: UUID()))
        // A new connection asks again.
        unlock.beginAttempt(id)
        XCTAssertTrue(unlock.needsVerification(for: id))
        _ = await unlock.verify(for: id, device: "A")
        XCTAssertEqual(gate.calls.count, 2)
        // The answer expires.
        offset = PasswordUnlock.attemptLifetime + .seconds(1)
        XCTAssertFalse(unlock.mayRead(for: id))
    }

    func testCancelFallsBackToTypingForThisAttempt() async {
        let gate = FakeGate([false])
        let unlock = unlock(gate)
        let id = UUID()
        let allowed = await unlock.verify(for: id, device: "A")
        XCTAssertFalse(allowed)
        XCTAssertFalse(unlock.mayRead(for: id))
        // No second prompt in the same attempt (the password sheet is shown instead).
        XCTAssertFalse(unlock.needsVerification(for: id))
        let again = await unlock.verify(for: id, device: "A")
        XCTAssertFalse(again)
        XCTAssertEqual(gate.calls.count, 1)
    }

    func testLockForgetsEverything() async {
        let gate = FakeGate([true])
        let unlock = unlock(gate)
        let id = UUID()
        _ = await unlock.verify(for: id, device: "A")
        XCTAssertTrue(unlock.allowsUnattendedRead)
        unlock.lock()
        XCTAssertFalse(unlock.allowsUnattendedRead)
        XCTAssertTrue(unlock.needsVerification(for: id))
    }

    func testConcurrentRequestsShareOnePrompt() async {
        let gate = FakeGate([true])
        let unlock = unlock(gate)
        async let first = unlock.verify(for: UUID(), device: "A")
        async let second = unlock.verify(for: UUID(), device: "B")
        let results = await [first, second]
        XCTAssertEqual(results, [true, true])
        XCTAssertEqual(gate.calls.count, 1)
    }
}
