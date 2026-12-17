import Foundation

/// A token bucket in front of SFTP reads and writes, so file transfers leave
/// bandwidth to a remote session on the same device. `nil` rate means no limit.
///
/// Requests may overdraw the bucket; the next request then waits until the debt is paid,
/// so the average stays at the rate whatever the request size.
public final class TransferThrottle: @unchecked Sendable {
    /// No cap goes below this (16 KB/s): low enough to give way on a 2 Mbit/s link, and a
    /// transfer still moves.
    public static let minimumRate: Double = 16_000
    /// The smallest request while limited.
    static let minimumChunk = 8 * 1024
    /// Credit saved while idle, in seconds of the rate.
    static let burstSeconds = 0.25
    /// Bytes in flight while limited, in seconds of the rate: what is already queued keeps the
    /// link busy whatever the cap, so it stays short.
    static let inFlightSeconds = 0.5
    /// Bytes in flight while a transfer next to a session is still measuring its speed.
    public static let probeWindow = 256 * 1024

    private let lock = NSLock()
    private let clock = ContinuousClock()
    private var rate: Double?
    private var probing = false
    private var tokens: Double = 0
    private var last: ContinuousClock.Instant

    public init(bytesPerSecond: Double? = nil) {
        last = clock.now
        rate = bytesPerSecond.map(Self.clamped)
    }

    private static func clamped(_ rate: Double) -> Double {
        rate.isFinite ? max(rate, minimumRate) : minimumRate
    }

    /// Request size while limited: at most a quarter second of the rate, so one request never
    /// fills a slow link for long. Unlimited transfers keep `preferred`.
    public func chunkSize(_ preferred: Int) -> Int {
        guard let rate = bytesPerSecond else { return preferred }
        return min(preferred, max(Self.minimumChunk, Int(rate * Self.burstSeconds)))
    }

    /// Most bytes a transfer keeps in flight: half a second of the rate while limited (at least
    /// two smallest requests), at most `probeWindow` while measuring, else `preferred`.
    public func inFlightLimit(_ preferred: Int) -> Int {
        lock.withLock {
            var limit = preferred
            if probing { limit = min(limit, Self.probeWindow) }
            if let rate { limit = min(limit, max(2 * Self.minimumChunk, Int(rate * Self.inFlightSeconds))) }
            return limit
        }
    }

    /// While on, transfers keep at most `probeWindow` in flight (a session is open and the cap is
    /// still being measured).
    public func setProbing(_ on: Bool) {
        lock.withLock { probing = on }
    }

    /// The current cap in bytes per second, or nil when unlimited.
    public var bytesPerSecond: Double? { lock.withLock { rate } }

    /// Changes the cap (at least `minimumRate`); nil lifts it.
    public func setRate(_ bytesPerSecond: Double?) {
        lock.withLock {
            let new = bytesPerSecond.map(Self.clamped)
            if rate == nil, new != nil {
                // Starting to limit: no saved credit, so the cap holds from the first byte.
                tokens = 0
                last = clock.now
            }
            rate = new
        }
    }

    /// Waits until `count` bytes may be sent. Throws when the task is cancelled.
    public func take(_ count: Int) async throws {
        let wait: Duration? = lock.withLock {
            guard let rate else { return nil }
            let now = clock.now
            let elapsed = now - last
            last = now
            let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
            tokens = min(rate * Self.burstSeconds, tokens + seconds * rate)
            tokens -= Double(count)
            guard tokens < 0 else { return nil }
            return .seconds(-tokens / rate)
        }
        if let wait { try await Task.sleep(for: wait) }
    }
}
