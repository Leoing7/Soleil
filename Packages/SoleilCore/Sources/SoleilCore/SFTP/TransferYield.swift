import Foundation

/// How fast file transfers may go while a remote session to the same device is open.
///
/// The first cap is 60% of the last speed test for that direction until the transfer has run
/// 3 s, then 60% of what it reached in those 3 s when that is lower (or when there is no speed
/// test): a test from a faster network never leaves the cap far above the link. It halves when the session's round trip grows by more
/// than half (and at least 10 ms) or its frame rate falls by more than 30% while the screen
/// is busy, two samples in a row; after 10 s without that it rises 20% every 2 s, back to
/// the first cap. It never goes below `TransferThrottle.minimumRate` (16 KB/s).
public struct TransferYieldPolicy: Equatable, Sendable {
    public static let share = 0.6
    public static let probeSeconds: TimeInterval = 3
    public static let rttRise = 1.5
    public static let rttMarginMs = 10.0
    public static let fpsDrop = 0.7
    /// Frame-rate drops count only while the session still receives this much: an idle screen
    /// sends few frames whatever the transfer does.
    public static let busySessionMbps = 1.0
    public static let minimumBusyFPS = 10.0
    public static let holdSeconds: TimeInterval = 5
    public static let calmSeconds: TimeInterval = 10
    public static let stepSeconds: TimeInterval = 2
    public static let stepUp = 1.2

    /// Bytes per second the cap returns to; nil while the transfer is still being measured.
    public private(set) var initialCap: Double?
    public private(set) var cap: Double?
    public private(set) var baselineRTT: Double?
    public private(set) var baselineFPS: Double?
    private var probeStart: Date?
    private var probeBytes: UInt64 = 0
    private var probed = false
    private var badSamples = 0
    private var lastHalved: Date?
    private var calmSince: Date?
    private var lastStep: Date?

    /// - Parameters:
    ///   - speedTestBytesPerSecond: the last measured speed in the transfer's direction.
    ///   - baselineRTT, baselineFPS: the session before the transfer started.
    public init(speedTestBytesPerSecond: Double?, baselineRTT: Double?, baselineFPS: Double?) {
        if let speed = speedTestBytesPerSecond, speed > 0 {
            initialCap = max(TransferThrottle.minimumRate, speed * Self.share)
            cap = initialCap
        }
        self.baselineRTT = baselineRTT
        self.baselineFPS = baselineFPS
    }

    /// Still measuring the transfer's own speed (its first `probeSeconds`).
    public var isMeasuring: Bool { !probed }

    /// The transfer's byte count. After `probeSeconds` the first cap becomes 60% of the
    /// measured speed, unless a speed test gave a lower one.
    public mutating func observeTransfer(bytes: UInt64, at time: Date) {
        guard !probed else { return }
        guard let probeStart else {
            probeStart = time
            probeBytes = bytes
            return
        }
        let elapsed = time.timeIntervalSince(probeStart)
        guard elapsed >= Self.probeSeconds, bytes > probeBytes else { return }
        probed = true
        let measured = max(TransferThrottle.minimumRate, Double(bytes - probeBytes) / elapsed * Self.share)
        guard measured < initialCap ?? .infinity else { return }
        initialCap = measured
        cap = min(cap ?? measured, measured)
    }

    /// One session sample (about once a second).
    public mutating func observeSession(rttMs: Double?, fps: Double?, downloadMbps: Double?, at time: Date) {
        if baselineRTT == nil { baselineRTT = rttMs }
        if baselineFPS == nil { baselineFPS = fps }
        guard let initialCap, let current = cap else { return }

        var rttBad = false
        if let rttMs, let base = baselineRTT {
            rttBad = rttMs > base * Self.rttRise && rttMs - base >= Self.rttMarginMs
        }
        var fpsBad = false
        if let fps, let base = baselineFPS, base >= Self.minimumBusyFPS, (downloadMbps ?? 0) >= Self.busySessionMbps {
            fpsBad = fps < base * Self.fpsDrop
        }
        if rttBad || fpsBad {
            badSamples += 1
            calmSince = nil
            lastStep = nil
            guard badSamples >= 2 else { return }
            if lastHalved.map({ time.timeIntervalSince($0) >= Self.holdSeconds }) ?? true {
                cap = max(TransferThrottle.minimumRate, current / 2)
                lastHalved = time
            }
            return
        }
        badSamples = 0
        guard let calm = calmSince else {
            calmSince = time
            return
        }
        guard current < initialCap, time.timeIntervalSince(calm) >= Self.calmSeconds else { return }
        if lastStep.map({ time.timeIntervalSince($0) >= Self.stepSeconds }) ?? true {
            cap = min(initialCap, current * Self.stepUp)
            lastStep = time
        }
    }

    /// The median of recent values, for a baseline taken before the transfer.
    public static func median(_ values: [Double]) -> Double? {
        let sorted = values.filter(\.isFinite).sorted()
        guard !sorted.isEmpty else { return nil }
        let middle = sorted.count / 2
        return sorted.count % 2 == 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
    }
}
