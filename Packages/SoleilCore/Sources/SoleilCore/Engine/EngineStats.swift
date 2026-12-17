import Foundation

public struct TimingPercentiles: Codable, Equatable, Sendable {
    public var p50: Double
    public var p95: Double
    public var max: Double

    public init(p50: Double, p95: Double, max: Double) {
        self.p50 = p50
        self.p95 = p95
        self.max = max
    }
}

/// One interval of engine measurements. Unavailable measurements are omitted on the wire.
public struct EngineStats: Codable, Equatable, Sendable {
    public var t: UInt64
    public var rxBytes: UInt64?
    public var txBytes: UInt64?
    public var txPackets: UInt64?
    public var srtt: Double?
    public var rttvar: Double?
    public var rto: Double?
    public var cwnd: UInt64?
    public var sndQueued: UInt64?
    public var retxPackets: UInt64?
    public var oooBytes: UInt64?
    public var loopback: Bool?
    public var cmds: [String: UInt64]?
    public var framesDecoded: UInt64?
    public var decode: TimingPercentiles?
    public var framesPresented: UInt64?
    public var present: TimingPercentiles?
    public var hwDecode: Bool?
    /// Channel counters are `[received, sent]` for this report's interval.
    public var ch: [String: [UInt64]]?
    public var input: UInt64?
    public var width: Int?
    public var height: Int?
    public var winW: Int?
    public var winH: Int?
    public var winX: Int?
    public var winY: Int?
    public var scale: Double?
    public var fullscreen: Bool?
    public var transport: String?

    public init(t: UInt64) { self.t = t }

    /// SDL client-space coordinates and logical size for restoring a windowed session.
    public var windowRestoreValue: String? {
        guard fullscreen == false, let winW, let winH, let winX, let winY, let scale,
              scale.isFinite, scale > 0, (-100_000...100_000).contains(winX),
              (-100_000...100_000).contains(winY) else { return nil }
        let width = (Double(winW) / scale).rounded()
        let height = (Double(winH) / scale).rounded()
        guard (1...100_000).contains(width), (1...100_000).contains(height) else { return nil }
        return "\(winX),\(winY),\(Int(width)),\(Int(height))"
    }
}

public struct EngineAutoDetect: Codable, Equatable, Sendable {
    public var bandwidthKbps: Double
    public var rttMs: Double

    public init(bandwidthKbps: Double, rttMs: Double) {
        self.bandwidthKbps = bandwidthKbps
        self.rttMs = rttMs
    }
}
