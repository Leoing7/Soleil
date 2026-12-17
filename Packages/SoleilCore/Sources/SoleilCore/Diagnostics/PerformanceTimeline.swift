import Foundation

/// Where a round-trip time shown for a session was measured.
public enum RoundTripSource: Equatable, Sendable {
    /// The session's own TCP connection, as the engine's socket sees it.
    case session
    /// A ping or handshake Soleil sends during the session; nil source in older archives.
    case probe(PathProbeSource?)

    public var label: String {
        switch self {
        case .session: return "会话 TCP"
        case .probe(let source): return source?.label ?? "路径探测"
        }
    }

    /// For tooltips: what the number means.
    public var explanation: String {
        switch self {
        case .session: return "会话 TCP 连接本身的往返时间"
        case .probe(.hostPing): return "每 5 秒 ping 一次远程主机得到的往返时间"
        case .probe(.jumpPing): return "每 5 秒 ping 一次 SSH 跳板得到的往返时间；跳板到远程电脑这一段不在里面"
        case .probe(.jumpHandshake): return "每 5 秒和 SSH 跳板做一次 TCP 握手得到的往返时间；跳板到远程电脑这一段不在里面"
        case .probe(nil): return "会话期间探测得到的往返时间"
        }
    }
}

/// Rates and gauges from one metrics sample, shared by summaries and both monitor modes.
public struct PerformanceMeasurement: Sendable {
    /// The engine's TCP round trip, unless it only reaches this Mac (an SSH forward) or reads far below the
    /// ping: a TUN-mode proxy (Clash and the like) answers the TCP handshake itself, so the socket says ~1 ms.
    static func roundTrip(engine: EngineStats?, probe: Double?) -> Double? {
        roundTripReading(engine: engine, probe: probe, probeSource: nil)?.milliseconds
    }

    static func roundTripReading(engine: EngineStats?, probe: Double?,
                                 probeSource: PathProbeSource?) -> (milliseconds: Double, source: RoundTripSource)? {
        let socket = engine?.loopback == true ? nil : engine?.srtt
        if let socket, let probe, socket * 2 < probe { return (probe, .probe(probeSource)) }
        if let socket { return (socket, .session) }
        return probe.map { ($0, .probe(probeSource)) }
    }

    /// Where `values[.rttMs]` came from.
    public let rttSource: RoundTripSource?

    /// Every round trip this sample has, each with its source, the one in `values[.rttMs]` first:
    /// "到跳板 18 ms · 会话 TCP 1 ms".
    public var roundTripDetail: String? {
        var parts: [(RoundTripSource, Double)] = []
        if let socket = sample.engine?.srtt, sample.engine?.loopback != true { parts.append((.session, socket)) }
        if let probe = sample.network?.probeRttMs { parts.append((.probe(sample.network?.probeSource), probe)) }
        guard !parts.isEmpty else { return nil }
        if let chosen = rttSource, let index = parts.firstIndex(where: { $0.0 == chosen }), index > 0 {
            parts.insert(parts.remove(at: index), at: 0)
        }
        var text = parts.map { "\($0.0.label) \(PerformanceMeasurement.milliseconds($0.1))" }
            .joined(separator: " · ")
        if let measuredAt = sample.network?.probeMeasuredAt, sample.network?.probeRttMs != nil {
            let age = Int(sample.time.timeIntervalSince(measuredAt).rounded())
            if age >= 1 { text += "（探测于 \(age) 秒前）" }
        }
        return text
    }

    static func milliseconds(_ value: Double) -> String {
        value < 10 ? value.formatted(.number.precision(.fractionLength(0...1))) + " ms"
                   : "\(Int(value.rounded())) ms"
    }

    public typealias Key = MetricsSessionSummary.MetricKey
    public let values: [Key: Double]
    public let sample: MetricsSample
    public let engineInterval: TimeInterval?

    public init(_ sample: MetricsSample, previousEngineTime: UInt64?, nominalInterval: TimeInterval) {
        self.sample = sample
        let fallback = nominalInterval.isFinite ? max(0.001, nominalInterval) : 1
        engineInterval = sample.engine.map { engine in
            previousEngineTime.flatMap { engine.t > $0 ? Double(engine.t - $0) / 1_000 : nil } ?? fallback
        }
        var values: [Key: Double] = [:]
        func add(_ key: Key, _ value: Double?) {
            guard let value, value.isFinite else { return }
            values[key] = value
        }
        if let engine = sample.engine {
            let elapsed = engineInterval ?? 1
            add(.decodedFPS, engine.framesDecoded.map { Double($0) / elapsed })
            add(.presentedFPS, engine.framesPresented.map { Double($0) / elapsed })
            add(.downloadMbps, engine.rxBytes.map { Double($0) * 8 / elapsed / 1e6 })
            add(.uploadMbps, engine.txBytes.map { Double($0) * 8 / elapsed / 1e6 })
            add(.rttVariationMs, engine.loopback == true ? nil : engine.rttvar)
            add(.retryTimeoutMs, engine.loopback == true ? nil : engine.rto)
            add(.retransmits, engine.retxPackets.map { Double($0) })
            add(.tcpOutboundPackets, engine.txPackets.map { Double($0) })
            add(.tcpOutOfOrderBytes, engine.oooBytes.map { Double($0) })
            add(.tcpCongestionWindow, engine.cwnd.map { Double($0) })
            add(.tcpQueuedBytes, engine.sndQueued.map { Double($0) })
            add(.inputPerSecond, engine.input.map { Double($0) / elapsed })
            add(.decodeP50Ms, engine.decode?.p50)
            add(.decodeP95Ms, engine.decode?.p95)
            add(.decodeMaxMs, engine.decode?.max)
            add(.presentP50Ms, engine.present?.p50)
            add(.presentP95Ms, engine.present?.p95)
            add(.presentMaxMs, engine.present?.max)
        }
        let roundTrip = Self.roundTripReading(engine: sample.engine, probe: sample.network?.probeRttMs,
                                              probeSource: sample.network?.probeSource)
        add(.rttMs, roundTrip?.milliseconds)
        rttSource = roundTrip.flatMap { $0.milliseconds.isFinite ? $0.source : nil }
        add(.engineCPUPercent, sample.engineProcess?.cpuPercent)
        add(.engineMemoryBytes, sample.engineProcess?.memoryBytes.map { Double($0) })
        add(.sshCPUPercent, sample.sshProcess?.cpuPercent)
        add(.sshMemoryBytes, sample.sshProcess?.memoryBytes.map { Double($0) })
        add(.remoteCPUPercent, sample.remote?.cpuPercent)
        add(.remoteLoad, sample.remote?.loadAverage)
        add(.remoteMemoryPressurePercent, sample.remote?.memoryPressurePercent)
        add(.remoteServiceCPUPercent, sample.remote?.service?.cpuPercent)
        add(.remoteServiceMemoryBytes, sample.remote?.service?.memoryBytes.map { Double($0) })
        add(.wifiSignalDbm, sample.network?.rssiDbm.map { Double($0) })
        add(.wifiNoiseDbm, sample.network?.noiseDbm.map { Double($0) })
        add(.wifiTransmitMbps, sample.network?.transmitRateMbps)
        add(.thermalLevel, sample.thermal.map { Double($0) })

        self.values = values
    }

    var logNote: String {
        let summary: [(Key, String, String)] = [
            (.presentedFPS, "", " fps"), (.decodeP95Ms, "解码 p95 ", " ms"),
            (.downloadMbps, "下行 ", " Mbit/s"), (.rttMs, "RTT ", " ms"),
            (.retransmits, "重传 ", ""), (.engineCPUPercent, "引擎 CPU ", "%"),
        ]
        let parts = summary.compactMap { key, prefix, suffix in
            values[key].map { prefix + $0.formatted(.number.precision(.fractionLength(0...1))) + suffix }
        }
        return parts.isEmpty ? "性能：暂无指标" : "性能：" + parts.joined(separator: " · ")
    }
}

public extension MetricsRecord {
    var time: Date {
        switch self {
        case .sample(let sample): sample.time
        case .event(let event): event.time
        }
    }
}

public struct PerformanceTimeline: Sendable {
    public struct ChannelVolume: Identifiable, Sendable {
        public let id: String
        public var received: Double
        public var sent: Double
        public var total: Double { received + sent }
    }

    public let measurements: [PerformanceMeasurement]
    public let events: [MetricsEvent]

    public init(records: [MetricsRecord] = [], nominalInterval: TimeInterval = 1) {
        var measurements: [PerformanceMeasurement] = []
        var events: [MetricsEvent] = []
        var previousEngineTime: UInt64?
        for record in records.sorted(by: { $0.time < $1.time }) {
            switch record {
            case .event(let event):
                events.append(event)
            case .sample(let sample):
                measurements.append(PerformanceMeasurement(sample, previousEngineTime: previousEngineTime,
                                                           nominalInterval: nominalInterval))
                if let engine = sample.engine { previousEngineTime = engine.t }
            }
        }
        self.measurements = measurements
        self.events = events
    }

    public func measurements(in range: ClosedRange<Date>) -> ArraySlice<PerformanceMeasurement> {
        let start = index(where: { $0.sample.time >= range.lowerBound })
        let end = index(where: { $0.sample.time > range.upperBound })
        return measurements[start..<end]
    }

    public func measurement(nearest time: Date) -> PerformanceMeasurement? {
        let following = index(where: { $0.sample.time >= time })
        guard following > 0 else { return measurements.first }
        if following == measurements.endIndex { return measurements.last }
        let previous = measurements[following - 1]
        let next = measurements[following]
        return time.timeIntervalSince(previous.sample.time) <= next.sample.time.timeIntervalSince(time) ? previous : next
    }

    private func index(where comesAfter: (PerformanceMeasurement) -> Bool) -> Int {
        var lower = measurements.startIndex
        var upper = measurements.endIndex
        while lower < upper {
            let middle = lower + (upper - lower) / 2
            if comesAfter(measurements[middle]) {
                upper = middle
            } else {
                lower = middle + 1
            }
        }
        return lower
    }

    public static func channels(in measurements: ArraySlice<PerformanceMeasurement>) -> [ChannelVolume] {
        var volumes: [String: ChannelVolume] = [:]
        for measurement in measurements {
            for (name, bytes) in measurement.sample.engine?.ch ?? [:] where bytes.count == 2 {
                volumes[name, default: ChannelVolume(id: name, received: 0, sent: 0)].received += Double(bytes[0])
                volumes[name, default: ChannelVolume(id: name, received: 0, sent: 0)].sent += Double(bytes[1])
            }
        }
        return volumes.values.sorted {
            $0.total == $1.total ? $0.id < $1.id : $0.total > $1.total
        }
    }
}

/// "本次卡顿": a one-line reading of the last few seconds, only when the numbers point somewhere.
public enum StutterHint {
    /// - Parameter measurements: oldest first, live samples about a second apart.
    public static func evaluate(_ measurements: some Collection<PerformanceMeasurement>) -> String? {
        let recent = Array(measurements.suffix(30))
        return displayBacklog(recent) ?? latencyRise(recent)
    }

    /// The picture keeps changing, but frames are decoded faster than they reach the screen and
    /// each one takes long to present. A still desktop or a hidden window decodes almost nothing,
    /// so it never qualifies.
    static func displayBacklog(_ recent: [PerformanceMeasurement]) -> String? {
        let last = recent.suffix(5)
        guard last.count == 5, last.allSatisfy({ measurement in
            guard let decoded = measurement.values[.decodedFPS], decoded >= 5,
                  let presented = measurement.values[.presentedFPS],
                  let present = measurement.values[.presentP95Ms] else { return false }
            return presented < decoded * 0.8 && present >= 20
        }) else { return nil }
        return "画面解码得比显示得快、每帧显示耗时变长：本机显示处理可能积压，网络不是主因。"
    }

    /// The latest three readings from one source are well above that source's usual value.
    static func latencyRise(_ recent: [PerformanceMeasurement]) -> String? {
        guard let source = recent.last?.rttSource else { return nil }
        let readings = recent.compactMap { measurement -> Double? in
            measurement.rttSource == source ? measurement.values[.rttMs] : nil
        }
        guard readings.count >= 8 else { return nil }
        let latest = readings.suffix(3)
        let usual = median(Array(readings.dropLast(3)))
        let threshold = max(usual * 2, usual + 20)
        guard latest.allSatisfy({ $0 > threshold }) else { return nil }
        let now = median(Array(latest))
        let where_: String
        switch source {
        case .probe(.jumpPing), .probe(.jumpHandshake):
            where_ = "到 SSH 跳板这一段延迟升高（平时约 \(Int(usual.rounded())) ms，现在约 \(Int(now.rounded())) ms）；跳板之后的一段没有单独测量。"
        case .probe(.hostPing):
            where_ = "到远程主机的延迟升高（平时约 \(Int(usual.rounded())) ms，现在约 \(Int(now.rounded())) ms）：卡顿多半来自网络。"
        default:
            where_ = "会话连接的延迟升高（平时约 \(Int(usual.rounded())) ms，现在约 \(Int(now.rounded())) ms）：卡顿多半来自网络。"
        }
        return where_
    }

    static func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        guard !sorted.isEmpty else { return 0 }
        let middle = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
    }
}
