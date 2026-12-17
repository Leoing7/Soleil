import Foundation

public struct ConnectionTiming: Codable, Equatable, Sendable {
    public enum Preparation: String, Codable, CodingKeyRepresentable, CaseIterable, Sendable {
        case route, wake, keychain, ssh
    }

    public struct Segment: Identifiable, Equatable, Sendable {
        public let id: String
        public let milliseconds: UInt64
    }

    public var preparation: [Preparation: UInt64] = [:]
    public var engineStartMilliseconds: UInt64?
    public var enginePhases: [String: UInt64] = [:]
    public var reusedSSH = false

    public init() {}

    public mutating func recordEngine(_ phase: EngineConnectionPhase, elapsedMs: UInt64, observedAtMs: UInt64) {
        guard elapsedMs <= observedAtMs, enginePhases[phase.rawValue] == nil else { return }
        if engineStartMilliseconds == nil { engineStartMilliseconds = observedAtMs - elapsedMs }
        enginePhases[phase.rawValue] = elapsedMs
    }

    public var firstFrameMilliseconds: UInt64? {
        guard let begin = engineStartMilliseconds, let frame = enginePhases[EngineConnectionPhase.firstFrame.rawValue],
              frame <= UInt64.max - begin else { return nil }
        return begin + frame
    }

    public var segments: [Segment] {
        var results = Preparation.allCases.compactMap { stage in
            preparation[stage].map { Segment(id: stage.rawValue, milliseconds: $0) }
        }
        var unmeasured = engineStartMilliseconds ?? 0
        for segment in results { unmeasured -= min(unmeasured, segment.milliseconds) }
        if unmeasured > 0 { results.append(Segment(id: "other-preparation", milliseconds: unmeasured)) }
        var previous: UInt64 = 0
        for phase in EngineConnectionPhase.allCases {
            guard let time = enginePhases[phase.rawValue], time >= previous else { continue }
            results.append(Segment(id: phase.rawValue, milliseconds: time - previous))
            previous = time
        }
        return results
    }

    public static func medianFirstFrame(in timings: [ConnectionTiming]) -> Double? {
        let times = timings.compactMap(\.firstFrameMilliseconds).sorted()
        guard !times.isEmpty else { return nil }
        let middle = times.count / 2
        if times.count.isMultiple(of: 2) { return (Double(times[middle - 1]) + Double(times[middle])) / 2 }
        return Double(times[middle])
    }
}
