import Foundation

public struct WiFiRTTSpike: Equatable, Sendable {
    public let time: Date
    public let rttMs: Double
}

public struct WiFiJitterEvidence: Equatable, Sendable {
    public let spikes: [WiFiRTTSpike]
    public let awdlActive: Bool
}

public enum WiFiJitter {
    private static let baselineDuration: TimeInterval = 60
    private static let minimumRunDuration: TimeInterval = 60
    private static let spikeDifference = 30.0
    private static let variationLimit = 0.3

    private struct Reading {
        let point: WiFiRTTSpike
        let awdlActive: Bool
    }

    /// Accepts samples ordered by their observation time.
    public static func detect(in samples: [MetricsSample]) -> WiFiJitterEvidence? {
        var baseline: [Reading] = []
        var run: [WiFiRTTSpike] = []
        var accepted: [Date: WiFiRTTSpike] = [:]
        var interface: String?
        var lastTime: Date?
        var engineTime: UInt64?
        var isTunnel: Bool?
        var windowStart = 0
        var wasHigh = false
        var awdlActive = false

        func reset() {
            baseline.removeAll(keepingCapacity: true)
            run.removeAll(keepingCapacity: true)
            lastTime = nil
            engineTime = nil
            isTunnel = nil
            windowStart = 0
            wasHigh = false
        }

        for sample in samples {
            guard let network = sample.network, network.available, network.interfaceType == "wifi" else {
                if lastTime != nil { reset() }
                continue
            }
            let tunnel = network.probeIsTunnel ?? (sample.engine?.loopback == true || isTunnel == true)
            if interface != network.interfaceName || (isTunnel != nil && isTunnel != tunnel) {
                reset()
                interface = network.interfaceName
            }

            let point: WiFiRTTSpike
            if tunnel {
                guard let rtt = network.probeRttMs else { continue }
                let time = network.probeMeasuredAt ?? sample.time
                if network.probeMeasuredAt == nil, let lastTime, time.timeIntervalSince(lastTime) < 4.5 { continue }
                point = WiFiRTTSpike(time: time, rttMs: rtt)
            } else {
                guard let engine = sample.engine, engine.t != engineTime, let rtt = engine.srtt else { continue }
                point = WiFiRTTSpike(time: sample.time, rttMs: rtt)
            }
            guard point.rttMs.isFinite, point.rttMs >= 0, lastTime.map({ point.time > $0 }) != false else { continue }
            let gapLimit: TimeInterval = tunnel ? 12 : 3
            if let lastTime, point.time.timeIntervalSince(lastTime) > gapLimit { reset() }
            lastTime = point.time
            engineTime = sample.engine?.t
            isTunnel = tunnel

            if let first = baseline.firstIndex(where: { point.time.timeIntervalSince($0.point.time) <= baselineDuration }) {
                baseline.removeFirst(first)
            } else {
                baseline.removeAll(keepingCapacity: true)
            }
            let high = baseline.count >= 4 && point.rttMs - median(baseline.map(\.point.rttMs)) > spikeDifference
            if high && !wasHigh {
                run.append(point)
                while windowStart + 4 < run.count,
                      point.time.timeIntervalSince(run[windowStart + 1].time) >= minimumRunDuration {
                    windowStart += 1
                }
                let candidates = run[windowStart...]
                if candidates.count >= 4, let first = candidates.first,
                   point.time.timeIntervalSince(first.time) >= minimumRunDuration,
                   regularlySpaced(candidates) {
                    for spike in candidates { accepted[spike.time] = spike }
                    awdlActive = awdlActive || network.awdlActive == true || baseline.contains(where: \.awdlActive)
                }
            }
            wasHigh = high
            baseline.append(Reading(point: point, awdlActive: network.awdlActive == true))
        }

        guard !accepted.isEmpty else { return nil }
        return WiFiJitterEvidence(spikes: accepted.values.sorted { $0.time < $1.time }, awdlActive: awdlActive)
    }

    private static func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        let middle = sorted.count / 2
        return sorted.count.isMultiple(of: 2) ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
    }

    private static func regularlySpaced(_ spikes: ArraySlice<WiFiRTTSpike>) -> Bool {
        let gaps = zip(spikes.dropFirst(), spikes).map { later, earlier in later.time.timeIntervalSince(earlier.time) }
        let mean = gaps.reduce(0, +) / Double(gaps.count)
        let variance = gaps.reduce(0.0) { sum, gap in sum + (gap - mean) * (gap - mean) } / Double(gaps.count)
        return mean > 0 && sqrt(variance) / mean < variationLimit
    }
}
