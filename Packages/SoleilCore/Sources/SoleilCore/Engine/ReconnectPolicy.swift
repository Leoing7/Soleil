import Foundation

public enum ReconnectPolicy {
    public static let recoverySeconds = 300
    public static let recoveryWindow: Duration = .seconds(recoverySeconds)

    public static func isNetworkExit(code: Int) -> Bool {
        code == 131 || code == 141 || code == 147
    }

    public static func canReopen(_ outcome: SessionOutcome) -> Bool {
        outcome.didConnect && !outcome.terminatedByUser && !outcome.terminatedBySignal
            && isNetworkExit(code: outcome.code)
    }

    /// Only a user-initiated launch may activate its window on the first connected event.
    public struct WindowActivation: Sendable {
        private var pending: Bool

        public init(automaticallyReopened: Bool = false) {
            pending = !automaticallyReopened
        }

        public mutating func take() -> Bool {
            defer { pending = false }
            return pending
        }
    }

    public static func tunnelBackoff(attempt: Int) -> Duration {
        let backoff: [Int] = [1, 2, 4, 8, 15, 30]
        let index = min(max(attempt, 1), backoff.count) - 1
        return .seconds(backoff[index])
    }

    public static func shouldRestartTunnel(stderr: [String], exitStatus: Int32?) -> Bool {
        let failure = SSHTunnelFailure.describe(stderr: stderr, exitStatus: exitStatus, server: "")
        return !failure.passwordRejected && !failure.hostKeyChanged
    }

    public enum TunnelAttempt: Sendable {
        case ready, retry, stop
    }

    /// The main actor coordinates the lifetime of the SSH process and its associated session.
    @MainActor
    public static func restartTunnel(
        until deadline: ContinuousClock.Instant,
        waitForNetwork: (ContinuousClock.Instant) async -> Bool,
        attempt: (Int, Duration) async -> TunnelAttempt,
        sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) async {
        var number = 1
        while !Task.isCancelled {
            let delay = tunnelBackoff(attempt: number)
            guard ContinuousClock.now + delay < deadline else { return }
            do { try await sleep(delay) } catch { return }
            guard !Task.isCancelled, await waitForNetwork(deadline), !Task.isCancelled else { return }
            let remaining = ContinuousClock.now.duration(to: deadline)
            guard remaining > .zero else { return }
            switch await attempt(number, remaining) {
            case .ready, .stop: return
            case .retry: number += 1
            }
        }
    }
}
