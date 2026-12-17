import Foundation

public struct ProcessMetrics: Codable, Equatable, Sendable {
    public var cpuPercent: Double?
    public var memoryBytes: UInt64?

    public init(cpuPercent: Double? = nil, memoryBytes: UInt64? = nil) {
        self.cpuPercent = cpuPercent
        self.memoryBytes = memoryBytes
    }
}

public struct NetworkMetrics: Codable, Equatable, Sendable {
    public var available: Bool
    public var interfaceName: String?
    public var interfaceType: String?
    public var rssiDbm: Int?
    public var noiseDbm: Int?
    public var transmitRateMbps: Double?
    public var channel: Int?
    public var probeRttMs: Double?
    public var probeMeasuredAt: Date?
    /// What `probeRttMs` measured; nil in archives from before it was recorded.
    public var probeSource: PathProbeSource?
    public var probeIsTunnel: Bool?
    public var awdlActive: Bool?

    public init(available: Bool) { self.available = available }
}

/// The path a session-time latency probe measured.
public enum PathProbeSource: String, Codable, Equatable, Sendable {
    /// Ping to the RDP host itself (a direct connection).
    case hostPing
    /// Ping to the SSH server an SSH route goes through.
    case jumpPing
    /// TCP handshake to that SSH server, for servers that drop ping.
    case jumpHandshake

    public var label: String {
        switch self {
        case .hostPing: return "到主机"
        case .jumpPing: return "到跳板"
        case .jumpHandshake: return "到跳板（TCP 握手）"
        }
    }
}

public struct RemoteLoadMetrics: Codable, Equatable, Sendable {
    public var loadAverage: Double?
    public var cpuPercent: Double?
    public var memoryPressurePercent: Double?
    public var service: ProcessMetrics?

    public init(loadAverage: Double? = nil, cpuPercent: Double? = nil,
                memoryPressurePercent: Double? = nil, service: ProcessMetrics? = nil) {
        self.loadAverage = loadAverage
        self.cpuPercent = cpuPercent
        self.memoryPressurePercent = memoryPressurePercent
        self.service = service
    }
}

public struct PreconnectionLatency: Codable, Equatable, Sendable {
    public let milliseconds: Int
    public let measuredAt: Date
}

public struct MetricsSample: Codable, Equatable, Sendable {
    public var time: Date
    public var engine: EngineStats?
    public var engineProcess: ProcessMetrics?
    public var sshProcess: ProcessMetrics?
    public var network: NetworkMetrics?
    public var remote: RemoteLoadMetrics?
    public var thermal: Int?
    public var lowPowerMode: Bool?
    public var preconnectionLatency: PreconnectionLatency?

    public init(time: Date = Date(), engine: EngineStats? = nil, engineProcess: ProcessMetrics? = nil,
                sshProcess: ProcessMetrics? = nil, network: NetworkMetrics? = nil, remote: RemoteLoadMetrics? = nil,
                thermal: Int? = nil, lowPowerMode: Bool? = nil) {
        self.time = time
        self.engine = engine
        self.engineProcess = engineProcess
        self.sshProcess = sshProcess
        self.network = network
        self.remote = remote
        self.thermal = thermal
        self.lowPowerMode = lowPowerMode
    }
}

public struct MetricsEvent: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case connecting, connected, reconnecting, reconnected, disconnected, tunnelRestart
        case networkChange, sleep, wake, marker, warning, error, autodetect
    }

    public var time: Date
    public var kind: Kind
    public var detail: String?

    public init(time: Date = Date(), kind: Kind, detail: String? = nil) {
        self.time = time
        self.kind = kind
        self.detail = detail
    }
}

public enum MetricsRecord: Codable, Equatable, Sendable {
    case sample(MetricsSample)
    case event(MetricsEvent)
}
