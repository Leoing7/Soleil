import Foundation

public struct DiagnosticFinding: Equatable, Sendable, Identifiable {
    public enum ID: String, Codable, Sendable {
        case localNetwork, sleep, noResponse, delay, packetLoss, bandwidth, decode, render
        case localResources, remoteLoad, channelTraffic, tunnel, engineExit
        case wifiJitter
    }
    public enum Severity: Int, Codable, Sendable {
        case note, warning, critical
    }

    public let id: ID
    public let severity: Severity
    public let title: String
    public let detail: String
    public let evidence: [Date]
    public let suggestion: String
}

public enum DiagnosticsThresholds {
    public static let disconnectWindow: TimeInterval = 120
    public static let noResponseSeconds: TimeInterval = 5
    public static let maximumSampleGap: TimeInterval = 3
    public static let highRTTMs = 80.0
    public static let highVariationMs = 30.0
    public static let retransmissionRate = 0.02
    public static let minimumTCPPackets = 50.0
    public static let weakWiFiDbm = -70
    public static let saturatedCapacity = 0.85...1.15
    public static let saturationSeconds: TimeInterval = 3
    public static let fpsDrop = 0.8
    public static let expectedFrameIntervalMs = 1000.0 / 30
    public static let minimumRenderFrames = 5.0
    public static let renderRatio = 0.7
    public static let seriousThermal = ProcessInfo.ThermalState.serious.rawValue
    public static let remoteCPU = 90.0
    public static let serviceCPU = 85.0
    public static let sshCPU = 70.0
    public static let minimumChannelBytes = 1_000_000.0
    public static let channelShare = 0.5
}

public enum DiagnosticsAnalyzer {
    private typealias Limits = DiagnosticsThresholds

    private struct Interval {
        let sample: MetricsSample
        let stats: EngineStats
        let seconds: TimeInterval?
        var fps: Double? { rate(stats.framesPresented) }
        var downloadMbps: Double? { rate(stats.rxBytes).map { $0 * 8 / 1e6 } }

        private func rate(_ count: UInt64?) -> Double? {
            guard let count, let seconds else { return nil }
            return Double(count) / seconds
        }
    }

    public static func analyze(records: [MetricsRecord], in range: ClosedRange<Date>? = nil,
                               disconnectReason: MetricsDisconnectReason? = nil, endedAt: Date? = nil,
                               bandwidthLimitMbps: Double? = nil) -> [DiagnosticFinding] {
        let window = range ?? endedAt.map { $0.addingTimeInterval(-Limits.disconnectWindow)...$0 }
        let selected = records.filter { window?.contains($0.diagnosticTime) != false }
        let samples = selected.compactMap { record -> MetricsSample? in
            if case .sample(let sample) = record { return sample }
            return nil
        }.sorted { $0.time < $1.time }
        let events = selected.compactMap { record -> MetricsEvent? in
            if case .event(let event) = record { return event }
            return nil
        }
        let intervals = engineIntervals(samples)
        var findings = [
            network(samples, events), sleep(events, endedAt: endedAt), noResponse(intervals),
            delay(samples), packetLoss(intervals), bandwidth(intervals, limit: bandwidthLimitMbps),
            decode(intervals), render(intervals), localResources(samples), remoteLoad(samples),
            channelTraffic(intervals), tunnel(samples, events), wifiJitter(samples),
        ].compactMap { $0 }
        if let disconnectReason, let endedAt, window?.contains(endedAt) != false,
           let exit = engineExit(disconnectReason, at: endedAt) {
            findings.append(exit)
        }
        return findings.enumerated().sorted {
            ($0.element.severity.rawValue, -$0.offset) > ($1.element.severity.rawValue, -$1.offset)
        }.map(\.element)
    }

    private static func make(_ id: DiagnosticFinding.ID, _ severity: DiagnosticFinding.Severity,
                             _ title: String, _ detail: String, _ times: [Date],
                             _ suggestion: String) -> DiagnosticFinding {
        DiagnosticFinding(id: id, severity: severity, title: title, detail: detail,
                          evidence: Array(Set(times)).sorted(), suggestion: suggestion)
    }

    private static func engineIntervals(_ samples: [MetricsSample]) -> [Interval] {
        var previous: EngineStats?
        return samples.compactMap { sample in
            guard let stats = sample.engine, stats.t != previous?.t else { return nil }
            defer { previous = stats }
            let seconds = previous.flatMap { stats.t > $0.t ? Double(stats.t - $0.t) / 1000 : nil }
            return Interval(sample: sample, stats: stats, seconds: seconds.flatMap {
                $0 <= Limits.maximumSampleGap ? $0 : nil
            })
        }
    }

    private static func network(_ samples: [MetricsSample], _ events: [MetricsEvent]) -> DiagnosticFinding? {
        var times = events.filter {
            $0.kind == .networkChange && ($0.detail == "offline" || $0.detail.map(MetricsRedaction.isInterfaceName) == true)
        }.map(\.time)
        var previous: NetworkMetrics?
        var interfaces = Set<String>()
        for sample in samples {
            guard let current = sample.network else { continue }
            let nameChanged = previous?.interfaceName != nil && current.interfaceName != nil &&
                previous?.interfaceName != current.interfaceName
            let typeChanged = previous?.interfaceType != nil && current.interfaceType != nil &&
                previous?.interfaceType != current.interfaceType
            if previous?.available != false && !current.available || nameChanged || typeChanged {
                times.append(sample.time)
                for name in [previous?.interfaceName, current.interfaceName].compactMap({ $0 })
                    where MetricsRedaction.isInterfaceName(name) {
                    interfaces.insert(name)
                }
            }
            previous = current
        }
        guard !times.isEmpty else { return nil }
        let names = interfaces.isEmpty ? "" : "（\(interfaces.sorted().joined(separator: "、"))）"
        return make(.localNetwork, .critical, "本机网络中断或切换",
                    "记录到网络不可用或接口变化\(names)。", times, "检查网线或 Wi-Fi，并在网络稳定后重试。")
    }

    private static func sleep(_ events: [MetricsEvent], endedAt: Date?) -> DiagnosticFinding? {
        let sleeps = events.filter { $0.kind == .sleep }.map(\.time)
        guard let last = sleeps.max() else { return nil }
        let woke = events.contains { $0.kind == .wake && $0.time > last }
        let detail = endedAt != nil && !woke
            ? "会话结束前记录到本机进入睡眠，期间没有唤醒记录。"
            : "所选时段记录到本机睡眠，睡眠期间网络可能暂停。"
        return make(.sleep, woke || endedAt == nil ? .warning : .critical, "本机进入睡眠", detail, sleeps,
                    "如果会话需要持续连接，请保持本机唤醒。")
    }

    private static func noResponse(_ intervals: [Interval]) -> DiagnosticFinding? {
        var streak = 0.0
        var previousRTO: Double?
        var baseline: Double?
        var startedAt: Date?
        for interval in intervals {
            let engine = interval.stats
            let rto = valid(engine.rto)
            defer { previousRTO = engine.loopback == true ? nil : rto }
            guard engine.loopback != true, engine.rxBytes == 0,
                  let retx = engine.retxPackets, retx > 0, let rto, let seconds = interval.seconds else {
                streak = 0
                startedAt = nil
                baseline = nil
                continue
            }
            if startedAt == nil { startedAt = interval.sample.time.addingTimeInterval(-seconds) }
            if baseline == nil { baseline = previousRTO ?? rto }
            streak += seconds
            if streak >= Limits.noResponseSeconds, let baseline, rto > baseline, let startedAt {
                return make(.noResponse, .critical, "对方未响应",
                            "连续 \(number(streak)) 秒未收到数据，同时出现重传且 TCP 重试超时升高。",
                            [startedAt, interval.sample.time], "检查网络通路和设备电源，确认设备可达后再连接。")
            }
        }
        return nil
    }

    private static func delay(_ samples: [MetricsSample]) -> DiagnosticFinding? {
        let rtts = samples.compactMap { sample -> (Double, Date)? in
            let measured = sample.engine?.loopback == true ? nil : sample.engine?.srtt
            return valid(measured ?? sample.network?.probeRttMs).map { ($0, sample.time) }
        }
        let variations = samples.compactMap { sample -> (Double, Date)? in
            guard sample.engine?.loopback != true else { return nil }
            return valid(sample.engine?.rttvar).map { ($0, sample.time) }
        }
        let values = [(percentile(rtts), Limits.highRTTMs, "RTT"),
                      (percentile(variations), Limits.highVariationMs, "抖动")].compactMap { value, limit, label in
            value.flatMap { $0.0 > limit ? ("\(label) p95 \(number($0.0)) ms", $0.1) : nil }
        }
        guard !values.isEmpty else { return nil }
        return make(.delay, .warning, "延迟或抖动偏高", values.map(\.0).joined(separator: "，"),
                    values.map(\.1), "将网络类型设为“自动”，并尝试 AVC420。")
    }

    private static func packetLoss(_ intervals: [Interval]) -> DiagnosticFinding? {
        let paired = intervals.filter { $0.stats.loopback != true && $0.stats.txPackets != nil && $0.stats.retxPackets != nil }
        let packets = paired.reduce(0.0) { $0 + Double($1.stats.txPackets ?? 0) }
        let retries = paired.reduce(0.0) { $0 + Double($1.stats.retxPackets ?? 0) }
        guard packets >= Limits.minimumTCPPackets, retries / packets > Limits.retransmissionRate else { return nil }
        let weak = paired.filter { $0.sample.network?.interfaceType == "wifi" }
            .compactMap { $0.sample.network?.rssiDbm }.min()
        let signal = weak.flatMap { $0 < Limits.weakWiFiDbm ? "，同时 Wi-Fi 信号低至 \($0) dBm" : nil } ?? ""
        return make(.packetLoss, .warning, "TCP 重传率偏高", "重传率 \(number(retries / packets * 100))%\(signal)。",
                    paired.filter { $0.stats.retxPackets ?? 0 > 0 }.map(\.sample.time),
                    "检查网络拥塞和无线信号，有条件时尝试有线网络。")
    }

    private static func wifiJitter(_ samples: [MetricsSample]) -> DiagnosticFinding? {
        guard let evidence = WiFiJitter.detect(in: samples) else { return nil }
        let awdl = evidence.awdlActive ? "采样期间检测到 awdl0 处于运行状态。" : ""
        return make(.wifiJitter, .warning, "Wi-Fi 延迟出现规律性的尖峰",
                    "在 \(evidence.spikes.count) 个时间点观测到延迟尖峰。隔空投送、接力或随航的后台扫描可能产生相似表现。\(awdl)",
                    evidence.spikes.map(\.time), "在“设置 › 连接 › Wi-Fi 低延迟”中打开“远程会话期间关闭 AWDL”，或者改用有线网络。")
    }

    private static func bandwidth(_ intervals: [Interval], limit: Double?) -> DiagnosticFinding? {
        guard let limit = valid(limit), limit > 0 else { return nil }
        var baselineFPS: [Double] = []
        var saturatedFor = 0.0
        var evidence: [Date] = []
        for interval in intervals {
            guard let download = interval.downloadMbps, let fps = interval.fps, let elapsed = interval.seconds else {
                saturatedFor = 0
                evidence = []
                continue
            }
            if Limits.saturatedCapacity.contains(download / limit) {
                saturatedFor += elapsed
                evidence.append(interval.sample.time)
                if saturatedFor >= Limits.saturationSeconds, baselineFPS.count >= 2 {
                    let previous = baselineFPS.reduce(0, +) / Double(baselineFPS.count)
                    if previous > 0 && fps < previous * Limits.fpsDrop {
                        return make(.bandwidth, .warning, "下行接近带宽上限",
                                    "下行持续接近测得的 \(number(limit)) Mbit/s，显示帧率由约 \(number(previous)) 降至 \(number(fps)) fps。",
                                    evidence, "尝试降低分辨率或换用带宽占用更低的编码。")
                    }
                }
            } else {
                saturatedFor = 0
                evidence = []
                if fps > 0 { baselineFPS = Array((baselineFPS + [fps]).suffix(8)) }
            }
        }
        return nil
    }

    private static func decode(_ intervals: [Interval]) -> DiagnosticFinding? {
        let slow = intervals.filter { ($0.stats.framesDecoded ?? 0) > 0 &&
            (valid($0.stats.decode?.p95) ?? 0) > Limits.expectedFrameIntervalMs
        }
        let software = intervals.filter { interval in
            guard interval.stats.hwDecode == false, (interval.stats.framesDecoded ?? 0) > 0 else { return false }
            let commands = interval.stats.cmds
            return (commands?["avc420"] ?? 0) > 0 || (commands?["avc444"] ?? 0) > 0
        }
        guard !slow.isEmpty || !software.isEmpty else { return nil }
        var detail: [String] = []
        if let peak = slow.compactMap({ $0.stats.decode?.p95 }).max() {
            detail.append("解码 p95 最高 \(number(peak)) ms，超过 30 fps 的帧间隔")
        }
        if !software.isEmpty { detail.append("检测到 H.264 使用软件解码") }
        return make(.decode, slow.isEmpty ? .note : .warning, "本机解码时间较长", detail.joined(separator: "；"),
                    (slow + software).map(\.sample.time), "检查引擎的硬件解码支持，或降低画质和分辨率。")
    }

    private static func render(_ intervals: [Interval]) -> DiagnosticFinding? {
        let pairs = intervals.filter { $0.stats.framesDecoded != nil && $0.stats.framesPresented != nil }
        let decoded = pairs.reduce(0.0) { $0 + Double($1.stats.framesDecoded ?? 0) }
        let displayed = pairs.reduce(0.0) { $0 + Double($1.stats.framesPresented ?? 0) }
        guard decoded >= Limits.minimumRenderFrames, displayed < decoded * Limits.renderRatio else { return nil }
        return make(.render, .warning, "显示帧明显少于解码帧", "解码 \(number(decoded)) 帧，显示 \(number(displayed)) 帧。",
                    pairs.filter { ($0.stats.framesDecoded ?? 0) > ($0.stats.framesPresented ?? 0) }.map(\.sample.time),
                    "如果窗口处于前台仍持续出现，请降低分辨率或检查显示器和本机 GPU 负载。")
    }

    private static func localResources(_ samples: [MetricsSample]) -> DiagnosticFinding? {
        let hot = samples.filter { ($0.thermal ?? 0) >= Limits.seriousThermal }
        let low = samples.filter { $0.lowPowerMode == true }
        guard !hot.isEmpty || !low.isEmpty else { return nil }
        let evidence = [hot.isEmpty ? nil : "系统热状态达到“严重”或以上", low.isEmpty ? nil : "低电量模式已开启"]
            .compactMap { $0 }.joined(separator: "，")
        return make(.localResources, hot.isEmpty ? .note : .warning, "本机性能可能受限", evidence,
                    (hot + low).map(\.time), "查看电源和散热状况，关闭占用较高的本机任务。")
    }

    private static func remoteLoad(_ samples: [MetricsSample]) -> DiagnosticFinding? {
        let busy = samples.filter { (valid($0.remote?.cpuPercent) ?? 0) > Limits.remoteCPU }
        let service = samples.filter { (valid($0.remote?.service?.cpuPercent) ?? 0) >= Limits.serviceCPU }
        guard !busy.isEmpty || !service.isEmpty else { return nil }
        let detail = [busy.compactMap { $0.remote?.cpuPercent }.max().map { "整机 CPU 达到 \(number($0))%" },
                      service.compactMap { $0.remote?.service?.cpuPercent }.max().map { "桌面服务占用 \(number($0))%" }]
            .compactMap { $0 }.joined(separator: "，")
        return make(.remoteLoad, .warning, "远程主机负载较高", detail, (busy + service).map(\.time),
                    "检查远程主机正在运行的任务及远程桌面服务的资源占用。")
    }

    private static func channelTraffic(_ intervals: [Interval]) -> DiagnosticFinding? {
        let names = ["rdpdr": "设备与共享文件夹", "rdpsnd": "声音", "audin": "麦克风",
                     "cliprdr": "剪贴板", "rdpecam": "摄像头", "other": "其他通道"]
        var bytes: [String: Double] = [:]
        var times: [String: [Date]] = [:]
        for interval in intervals {
            for (key, pair) in interval.stats.ch ?? [:] where pair.count == 2 && (key == "rdpgfx" || names[key] != nil) {
                let amount = pair.reduce(0.0) { $0 + Double($1) }
                bytes[key, default: 0] += amount
                if amount > 0 { times[key, default: []].append(interval.sample.time) }
            }
        }
        let total = bytes.values.reduce(0, +)
        guard total >= Limits.minimumChannelBytes,
              let channel = bytes.filter({ names[$0.key] != nil }).max(by: { $0.value < $1.value }),
              channel.value / total > Limits.channelShare, let name = names[channel.key] else { return nil }
        return make(.channelTraffic, .warning, "非图形通道占用较高",
                    "\(name)（\(channel.key)）占已记录通道流量的 \(number(channel.value / total * 100))%。",
                    times[channel.key] ?? [], "先暂停此通道上的传输或重定向，再观察画面是否恢复。")
    }

    private static func tunnel(_ samples: [MetricsSample], _ events: [MetricsEvent]) -> DiagnosticFinding? {
        let restarts = events.filter { $0.kind == .tunnelRestart }
        let errors = events.filter { $0.kind == .error && ($0.detail == "ssh-timeout" || $0.detail == "ssh-reset") }
        let cpu = samples.filter { (valid($0.sshProcess?.cpuPercent) ?? 0) >= Limits.sshCPU }
        guard !restarts.isEmpty || !errors.isEmpty || !cpu.isEmpty else { return nil }
        let details = [restarts.isEmpty ? nil : "SSH 隧道重启 \(restarts.count) 次",
                       errors.isEmpty ? nil : "SSH 报告超时或连接重置",
                       cpu.compactMap { $0.sshProcess?.cpuPercent }.max().map { "SSH CPU 达到 \(number($0))%" }]
            .compactMap { $0 }
        return make(.tunnel, .warning, "SSH 隧道出现异常", details.joined(separator: "，"),
                    (restarts + errors).map(\.time) + cpu.map(\.time), "检查 SSH 服务器和到它的网络，再试当前路线。")
    }

    private static func engineExit(_ reason: MetricsDisconnectReason, at endedAt: Date) -> DiagnosticFinding? {
        guard reason.kind == .failure || reason.kind == .signal,
              let error = ExitCodeCatalog.error(for: SessionOutcome(code: reason.code, tag: ExitCodeCatalog.tag(for: reason.code),
                  terminatedBySignal: reason.kind == .signal), endpoint: "远程设备") else { return nil }
        let suggestion: String
        switch error.action {
        case .retry: suggestion = "查看同一时段的会话事件后重试。"
        case .reenterPassword, .reenterSSHPassword: suggestion = "核对账户后重新输入凭据。"
        case .editConnection: suggestion = "检查连接设置，并运行“诊断连接”。"
        case .certificatePrompt: suggestion = "通过可信渠道核对服务器证书。"
        }
        return make(.engineExit, .warning, error.title, error.detail, [endedAt], suggestion)
    }

    private static func percentile(_ values: [(Double, Date)]) -> (Double, Date)? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted { $0.0 < $1.0 }
        return sorted[Int(ceil(Double(sorted.count) * 0.95)) - 1]
    }

    private static func valid(_ value: Double?) -> Double? {
        value.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    }

    private static func number(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0...1)))
    }
}

extension MetricsRecord {
    var diagnosticTime: Date {
        switch self {
        case .sample(let sample): sample.time
        case .event(let event): event.time
        }
    }
}
