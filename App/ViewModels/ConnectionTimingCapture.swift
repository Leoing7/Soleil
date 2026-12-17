import SoleilCore

struct ConnectionTimingCapture: Sendable {
    let started = ContinuousClock.now
    var timing = ConnectionTiming()
    private var pending: [ConnectionTiming.Preparation: ContinuousClock.Instant] = [:]

    mutating func begin(_ phase: ConnectionTiming.Preparation) {
        pending[phase] = .now
    }

    mutating func end(_ phase: ConnectionTiming.Preparation) {
        guard let start = pending.removeValue(forKey: phase) else { return }
        timing.preparation[phase, default: 0] += Self.milliseconds(since: start)
    }

    mutating func observe(_ phase: EngineConnectionPhase, elapsedMs: UInt64) {
        timing.recordEngine(phase, elapsedMs: elapsedMs, observedAtMs: Self.milliseconds(since: started))
    }

    private static func milliseconds(since start: ContinuousClock.Instant) -> UInt64 {
        let duration = start.duration(to: .now).components
        return UInt64(max(0, duration.seconds)) * 1_000 + UInt64(max(0, duration.attoseconds)) / 1_000_000_000_000_000
    }
}
