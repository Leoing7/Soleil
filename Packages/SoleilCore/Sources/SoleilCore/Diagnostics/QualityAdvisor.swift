import Foundation

public struct LatencyMeasurement: Codable, Equatable, Sendable {
    public let medianMilliseconds: Double?
    public let jitterMilliseconds: Double?
    public let attempts: Int
    public let failures: Int

    public init(samples: [Double?]) {
        let successful = samples.compactMap { $0 }.filter { $0.isFinite && $0 >= 0 }.sorted()
        attempts = samples.count
        failures = attempts - successful.count
        medianMilliseconds = Self.percentile(0.5, in: successful)
        if successful.count >= 2, let lower = Self.percentile(0.1, in: successful),
           let upper = Self.percentile(0.9, in: successful) {
            jitterMilliseconds = upper - lower
        } else {
            jitterMilliseconds = nil
        }
    }

    private static func percentile(_ proportionalIndex: Double, in values: [Double]) -> Double? {
        guard !values.isEmpty else { return nil }
        let index = proportionalIndex * Double(values.count - 1)
        let lower = Int(index.rounded(.down))
        let upper = Int(index.rounded(.up))
        return values[lower] + (values[upper] - values[lower]) * (index - Double(lower))
    }
}

public struct ConnectionSpeedMeasurement: Codable, Equatable, Sendable {
    public enum BandwidthSource: String, Codable, Sendable {
        case ssh, serverAutoDetect

        public var title: String {
            switch self {
            case .ssh: "经 SSH 测量"
            case .serverAutoDetect: "服务端连接检测"
            }
        }
    }

    public var latency: LatencyMeasurement?
    public var serverRttMilliseconds: Double?
    public var downloadMbps: Double?
    public var uploadMbps: Double?
    public var bandwidthSource: BandwidthSource?
    public var rttMilliseconds: Double? { latency?.medianMilliseconds ?? serverRttMilliseconds }

    public init(latency: LatencyMeasurement? = nil, serverRttMilliseconds: Double? = nil,
                downloadMbps: Double? = nil, uploadMbps: Double? = nil, bandwidthSource: BandwidthSource? = nil) {
        self.latency = latency
        self.serverRttMilliseconds = serverRttMilliseconds
        self.downloadMbps = downloadMbps
        self.uploadMbps = uploadMbps
        self.bandwidthSource = bandwidthSource
    }
}

public struct QualityRecommendation: Equatable, Sendable {
    public enum Setting: Sendable {
        case windowMode, resolution, pixelDensity, codec, network, dynamicResolution, visualEffects, sound, camera
    }

    public enum Tier: String, Equatable, Sendable {
        case lan, fast, standard, constrained

        public var title: String {
            switch self {
            case .lan: "局域网高清"
            case .fast: "高清"
            case .standard: "标准尺寸"
            case .constrained: "省流量"
            }
        }
    }

    public let tier: Tier
    public let overrides: RouteQualityOverrides
    public let rationale: String

    public func reason(for setting: Setting) -> String {
        switch setting {
        case .windowMode: "窗口模式可以让固定分辨率生效。"
        case .resolution: "缩小远程画面可减少需要编码和传输的像素。"
        case .pixelDensity: tier == .lan || tier == .fast
            ? "测得的带宽和延迟适合传输 Retina 画面。" : "标准尺寸可以降低传输像素量。"
        case .codec: tier == .lan
            ? "AVC444 能保留文字边缘和颜色细节，同时允许协商 AVC420。" : "AVC420 可以减少色度数据和带宽占用。"
        case .network: tier == .lan
            ? "当前测速符合局域网画质阈值。" : "自动模式允许服务端检测连接质量。"
        case .dynamicResolution: "Retina 可让远程分辨率跟随窗口。标准尺寸关闭动态分辨率。"
        case .visualEffects: tier == .lan
            ? "低延迟、高带宽可开启完整视觉效果。"
            : "减少动画和壁纸更新可以降低画面传输量。"
        case .sound: "声音在远程电脑播放，可减少向本机传输的数据。"
        case .camera: "关闭摄像头重定向可以节省上行带宽。"
        }
    }

    /// Applies to the base connection or only to the explicitly chosen route's existing overrides.
    @discardableResult
    public func apply(to profile: inout ConnectionProfile, routeID: UUID? = nil) -> Bool {
        guard let routeID else {
            overrides.apply(to: &profile)
            return true
        }
        guard let index = profile.routes.firstIndex(where: { $0.id == routeID }) else { return false }
        var effective = profile.routes[index].quality
        effective.codec = overrides.codec ?? effective.codec
        effective.network = overrides.network ?? effective.network
        effective.pixelDensity = overrides.pixelDensity ?? effective.pixelDensity
        effective.dynamicResolution = overrides.dynamicResolution ?? effective.dynamicResolution
        effective.resolution = overrides.resolution ?? effective.resolution
        effective.windowMode = overrides.windowMode ?? effective.windowMode
        effective.visualEffects = overrides.visualEffects ?? effective.visualEffects
        effective.sound = overrides.sound ?? effective.sound
        effective.camera = overrides.camera ?? effective.camera
        profile.routes[index].quality = effective
        return true
    }
}

public enum QualityAdvisor {
    public static func recommend(_ measurement: ConnectionSpeedMeasurement) -> QualityRecommendation? {
        let download = finite(measurement.downloadMbps)
        let latency = finite(measurement.rttMilliseconds)
        let jitter = finite(measurement.latency?.jitterMilliseconds)

        if download.map({ $0 < 8 }) == true || latency.map({ $0 >= 150 }) == true || jitter.map({ $0 >= 50 }) == true {
            var overrides = RouteQualityOverrides(codec: .avc420, network: .auto)
            overrides.pixelDensity = .standard
            overrides.dynamicResolution = false
            // A fixed resolution is available in windowed mode.
            overrides.windowMode = .windowed
            overrides.resolution = ResolutionOption(mode: .fixed, width: 1280, height: 800)
            overrides.visualEffects = VisualEffects(preset: .lowBandwidth)
            overrides.sound = .remote
            overrides.camera = false
            return QualityRecommendation(tier: .constrained, overrides: overrides,
                rationale: "带宽、延迟或抖动达到省流量阈值。缩小画面并减少转发，能降低流量。")
        }
        guard let download else { return nil }
        let tier: QualityRecommendation.Tier
        let description: String
        var overrides = RouteQualityOverrides(codec: .avc420, network: .auto)
        if download >= 80, let latency, latency < 5 {
            tier = .lan
            overrides.codec = .avc444
            overrides.network = .lan
            overrides.pixelDensity = .retina
            overrides.dynamicResolution = true
            overrides.visualEffects = VisualEffects(preset: .bestQuality)
            description = "下行至少 80 Mbit/s 且延迟低于 5 ms，可使用 Retina、AVC444 和完整视觉效果。"
        } else if download >= 25, let latency, latency < 40 {
            tier = .fast
            overrides.pixelDensity = .retina
            overrides.visualEffects = VisualEffects(preset: .balanced)
            description = "下行至少 25 Mbit/s 且延迟低于 40 ms，建议使用 Retina 和 AVC420。"
        } else {
            tier = .standard
            overrides.pixelDensity = .standard
            overrides.visualEffects = VisualEffects(preset: .balanced)
            description = "当前测量支持标准尺寸与 AVC420，可减少需要传输的像素。"
        }
        return QualityRecommendation(tier: tier, overrides: overrides, rationale: description)
    }

    private static func finite(_ number: Double?) -> Double? {
        number.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    }
}
