import Darwin
import Foundation

public struct MetricsSessionReference: Codable, Equatable, Sendable, Identifiable {
    public enum Route: String, Codable, Sendable {
        case direct, sshTunnel, jumpHost
    }

    public let id: UUID
    public let profileID: UUID
    public let startedAt: Date
    public let route: Route
    public let troubleshooting: Bool
    public let desktopScalePercent: Int?
    public let routeName: String?
    public let routeID: UUID?
    public let pixelDensity: DisplayOptions.PixelDensity?

    public init(id: UUID = UUID(), profileID: UUID, startedAt: Date = Date(), route: Route,
                troubleshooting: Bool = false, desktopScalePercent: Int? = nil, routeName: String? = nil,
                routeID: UUID? = nil, pixelDensity: DisplayOptions.PixelDensity? = nil) {
        self.id = id
        self.profileID = profileID
        self.startedAt = startedAt
        self.route = route
        self.troubleshooting = troubleshooting
        self.desktopScalePercent = desktopScalePercent
        self.routeName = routeName
        self.routeID = routeID
        self.pixelDensity = pixelDensity
    }

    private enum CodingKeys: String, CodingKey {
        case id, profileID, startedAt, route, troubleshooting, desktopScalePercent, routeName, routeID, pixelDensity
    }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(UUID.self, forKey: .id)
        profileID = try fields.decode(UUID.self, forKey: .profileID)
        startedAt = try fields.decode(Date.self, forKey: .startedAt)
        route = try fields.decode(Route.self, forKey: .route)
        troubleshooting = try fields.decodeIfPresent(Bool.self, forKey: .troubleshooting) ?? false
        desktopScalePercent = try fields.decodeIfPresent(Int.self, forKey: .desktopScalePercent)
        routeName = try fields.decodeIfPresent(String.self, forKey: .routeName)
        routeID = try fields.decodeIfPresent(UUID.self, forKey: .routeID)
        pixelDensity = (try? fields.decodeIfPresent(DisplayOptions.PixelDensity.self, forKey: .pixelDensity)) ?? nil
    }
}

public struct MetricsDisconnectReason: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case user, normal, signal, failure }

    public let kind: Kind
    public let code: Int
    public let tag: String?
    public let title: String

    public init(outcome: SessionOutcome) {
        code = outcome.code
        tag = outcome.terminatedBySignal ? nil : ExitCodeCatalog.tag(for: code)
        if outcome.terminatedByUser {
            kind = .user
            title = "用户结束会话"
        } else if outcome.terminatedBySignal {
            kind = .signal
            title = "会话引擎意外退出"
        } else if ExitCodeCatalog.silentCodes.contains(code) {
            kind = .normal
            title = code == 2 ? "远程会话已注销" : "会话已断开"
        } else {
            kind = .failure
            let codeOnly = SessionOutcome(code: code, tag: tag)
            title = ExitCodeCatalog.error(for: codeOnly, endpoint: "远程设备")?.title ?? "连接异常结束"
        }
    }
}

public struct MetricStatistics: Codable, Equatable, Sendable {
    public private(set) var average: Double
    public private(set) var worst: Double
    public private(set) var sampleCount: Int

    fileprivate init(_ value: Double) {
        average = value
        worst = value
        sampleCount = 1
    }

    fileprivate mutating func add(_ value: Double, lowerIsWorse: Bool) {
        sampleCount += 1
        average += (value - average) / Double(sampleCount)
        worst = lowerIsWorse ? min(worst, value) : max(worst, value)
    }
}

public struct MetricsSessionSummary: Codable, Equatable, Sendable, Identifiable {
    public enum MetricKey: String, Codable, CodingKeyRepresentable, Sendable {
        case decodedFPS, presentedFPS, downloadMbps, uploadMbps, rttMs, rttVariationMs, retryTimeoutMs
        case retransmits, decodeP95Ms, presentP95Ms, engineCPUPercent, engineMemoryBytes
        case sshCPUPercent, sshMemoryBytes, remoteCPUPercent, remoteLoad, remoteMemoryPressurePercent
        case remoteServiceCPUPercent, remoteServiceMemoryBytes, wifiSignalDbm, wifiNoiseDbm, wifiTransmitMbps
        case thermalLevel, tcpOutboundPackets, tcpOutOfOrderBytes, tcpCongestionWindow, tcpQueuedBytes, inputPerSecond
        case decodeP50Ms, decodeMaxMs, presentP50Ms, presentMaxMs

        fileprivate var lowerIsWorse: Bool {
            switch self {
            case .decodedFPS, .presentedFPS, .downloadMbps, .uploadMbps, .wifiSignalDbm, .wifiTransmitMbps: true
            default: false
            }
        }
    }

    public let session: MetricsSessionReference
    public let endedAt: Date
    public let durationSeconds: Double
    public let disconnectReason: MetricsDisconnectReason
    public let reconnectCount: Int
    public let statistics: [MetricKey: MetricStatistics]
    public let connectionTiming: ConnectionTiming?
    public var id: UUID { session.id }
}

public struct MetricsSessionLogMatch: Sendable {
    public let reference: MetricsSessionReference
    public let summary: MetricsSessionSummary?
}

public enum MetricsRedaction {
    private static let graphicCommands: Set<String> = [
        "avc444", "avc420", "progressive", "rfx", "planar", "clear", "uncompressed", "other",
    ]
    private static let channels: Set<String> = [
        "rdpgfx", "rdpsnd", "audin", "cliprdr", "rdpdr", "rdpecam", "other",
    ]
    private static let interfaceTypes: Set<String> = ["wifi", "wiredEthernet", "cellular", "loopback", "other"]
    private static let warningCategories: Set<String> = ["transport", "graphics", "audio", "devices", "security", "engine"]

    public static func record(_ record: MetricsRecord) -> MetricsRecord {
        switch record {
        case .sample(var sample):
            if var engine = sample.engine {
                engine.cmds = engine.cmds?.filter { graphicCommands.contains($0.key) }
                if engine.transport != "tcp" && engine.transport != "udp" { engine.transport = nil }
                engine.ch = engine.ch?.filter { channels.contains($0.key) && $0.value.count == 2 }
                sample.engine = engine
            }
            if let name = sample.network?.interfaceName, !isInterfaceName(name) { sample.network?.interfaceName = nil }
            if let type = sample.network?.interfaceType, !interfaceTypes.contains(type) { sample.network?.interfaceType = nil }
            return .sample(sample)
        case .event(var event):
            event.detail = event.detail.flatMap { detail in
                switch event.kind {
                case .warning, .error:
                    return warningCategories.contains(detail) ? detail : nil
                case .reconnecting:
                    let fields = detail.split(separator: "/", omittingEmptySubsequences: false)
                    guard fields.count == 3, fields.allSatisfy({ $0.utf8.count <= 10 && Int32($0).map { $0 >= 0 } == true })
                    else { return nil }
                    return fields.compactMap { Int32($0) }.map(String.init).joined(separator: "/")
                case .networkChange:
                    return detail == "offline" || detail == "online" || isInterfaceName(detail) ? detail : nil
                default:
                    return nil
                }
            }
            return .event(event)
        }
    }

    // BSD interface names are system labels. Limit the persisted form to recognized name patterns.
    static func isInterfaceName(_ name: String) -> Bool {
        let prefix = name.prefix { $0.isASCII && $0.isLetter }
        let suffix = name.dropFirst(prefix.count)
        return ["en", "utun", "bridge", "awdl", "llw", "lo", "ap", "gif", "stf", "anpi",
                "vlan", "bond", "ppp", "ipsec", "feth", "vmnet", "p2p", "pktap"].contains(String(prefix))
            && (1...4).contains(suffix.utf8.count)
            && suffix.utf8.allSatisfy { (48...57).contains($0) }
    }
}

/// Serializes session writes and retention on a background executor.
public actor MetricsStore {
    private struct ActiveSession {
        let reference: MetricsSessionReference
        let base: URL
        let handle: FileHandle?
        var aggregate = MetricsAggregate()
        var reconnectCount = 0
        var rateLimiter = MetricsEventRateLimiter()
        var lastNoteAt: Date
        var connectionTiming: ConnectionTiming?
    }

    let directory: URL
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private var active: [UUID: ActiveSession] = [:]

    public init(directory: URL = SessionLogs.directory) {
        self.directory = directory.standardizedFileURL
        encoder.outputFormatting = [.sortedKeys]
        encoder.dateEncodingStrategy = .secondsSince1970
        decoder.dateDecodingStrategy = .secondsSince1970
    }

    public func start(_ session: MetricsSessionReference, logFileURL: URL?, nominalInterval: Duration = .seconds(1),
                      connectionTiming: ConnectionTiming? = nil) {
        guard active[session.id] == nil else { return }
        let logBase = logFileURL?.deletingPathExtension().lastPathComponent
        let base = directory.appendingPathComponent(logBase ?? session.id.uuidString)
        let file = Self.metricsURL(base)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                  attributes: [.posixPermissions: 0o700])
        let descriptor = open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
        let handle = descriptor >= 0 ? FileHandle(fileDescriptor: descriptor, closeOnDealloc: true) : nil
        let elapsed = nominalInterval.components
        let interval = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
        var entry = ActiveSession(reference: session, base: base, handle: handle, lastNoteAt: session.startedAt,
                                  connectionTiming: connectionTiming)
        entry.aggregate.nominalInterval = max(0.001, interval)
        active[session.id] = entry
    }

    public func updateConnectionTiming(_ timing: ConnectionTiming, for sessionID: UUID) {
        active[sessionID]?.connectionTiming = timing
    }

    /// Returns a performance note every minute for the matching session log.
    @discardableResult
    public func append(_ proposed: MetricsRecord, to sessionID: UUID) -> String? {
        guard var session = active.removeValue(forKey: sessionID) else { return nil }
        defer { active[sessionID] = session }
        let record = MetricsRedaction.record(proposed)
        var note: String?
        switch record {
        case .sample(let sample):
            let measurement = session.aggregate.add(sample)
            if sample.time.timeIntervalSince(session.lastNoteAt) >= 60 {
                session.lastNoteAt = sample.time
                note = measurement.logNote
            }
        case .event(let event):
            guard session.rateLimiter.allows(event) else { return nil }
            if event.kind == .reconnecting { session.reconnectCount += 1 }
        }
        if let handle = session.handle, var bytes = try? encoder.encode(record) {
            bytes.append(0x0A)
            try? handle.write(contentsOf: bytes)
        }
        return note
    }

    @discardableResult
    public func finish(_ sessionID: UUID, endedAt: Date = Date(),
                       reason: MetricsDisconnectReason,
                       maximumAge: TimeInterval = 30 * 24 * 60 * 60) -> MetricsSessionSummary? {
        guard let session = active.removeValue(forKey: sessionID) else { return nil }
        try? session.handle?.close()
        let summary = MetricsSessionSummary(session: session.reference, endedAt: endedAt,
            durationSeconds: max(0, endedAt.timeIntervalSince(session.reference.startedAt)), disconnectReason: reason,
            reconnectCount: session.reconnectCount, statistics: session.aggregate.statistics,
            connectionTiming: session.connectionTiming)
        if let bytes = try? encoder.encode(summary) {
            let url = Self.summaryURL(session.base)
            try? bytes.write(to: url, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        }
        prune(now: endedAt, maximumAge: maximumAge)
        return summary
    }

    public func history(for profileID: UUID? = nil) -> [MetricsSessionSummary] {
        summaries().map(\.summary)
            .filter { profileID == nil || $0.session.profileID == profileID }
            .sorted { $0.session.startedAt > $1.session.startedAt }
    }

    public func logFileURL(for sessionID: UUID) -> URL? {
        guard let base = baseURL(for: sessionID) else { return nil }
        let url = base.appendingPathExtension("log")
        guard (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { return nil }
        return url
    }

    /// Locates the session paired with this exact log, even if retention removed the log itself.
    public func session(matchingLog logURL: URL, for profileID: UUID) -> MetricsSessionLogMatch? {
        guard logURL.isFileURL, logURL.pathExtension == "log",
              !logURL.lastPathComponent.hasPrefix(".") else { return nil }
        let base = logURL.standardizedFileURL.deletingPathExtension()
        guard base.deletingLastPathComponent().path == directory.path else { return nil }
        if let entry = active.values.first(where: { $0.base.path == base.path }) {
            guard entry.reference.profileID == profileID else { return nil }
            return MetricsSessionLogMatch(reference: entry.reference, summary: nil)
        }
        guard let summary = readSummary(at: Self.summaryURL(base)),
              summary.session.profileID == profileID else { return nil }
        return MetricsSessionLogMatch(reference: summary.session, summary: summary)
    }

    public func records(for sessionID: UUID, in range: ClosedRange<Date>? = nil) -> [MetricsRecord] {
        guard let base = baseURL(for: sessionID),
              let handle = try? FileHandle(forReadingFrom: Self.metricsURL(base)) else { return [] }
        defer { try? handle.close() }
        var lines = LineAccumulator()
        var records: [MetricsRecord] = []
        while let data = try? handle.read(upToCount: 64 * 1024), !data.isEmpty {
            for line in lines.append(data) {
                guard let record = try? decoder.decode(MetricsRecord.self, from: Data(line.utf8)) else { continue }
                if range?.contains(record.time) != false { records.append(record) }
            }
        }
        return records
    }

    public func prune(now: Date = Date(), maximumAge: TimeInterval = 30 * 24 * 60 * 60,
                      maximumBytes: Int64 = 500_000_000) {
        pruneSpeedTests(now: now, maximumAge: maximumAge)
        struct Generation {
            var files: [URL] = []
            var bytes: Int64 = 0
            var newestDate = Date.distantPast
        }
        let activeBases = Set(active.values.map(\.base))
        var sessions: [URL: Generation] = [:]
        var total: Int64 = 0
        for (file, base) in files() {
            guard let resource = try? file.resourceValues(forKeys: Self.fileKeys) else { continue }
            let bytes = Int64(resource.fileSize ?? 0)
            total += bytes
            guard !activeBases.contains(base) else { continue }
            sessions[base, default: Generation()].files.append(file)
            sessions[base, default: Generation()].bytes += bytes
            let date = resource.contentModificationDate ?? .distantPast
            if date > sessions[base, default: Generation()].newestDate {
                sessions[base, default: Generation()].newestDate = date
            }
        }
        let cutoff = now.addingTimeInterval(-maximumAge)
        for session in sessions.values.sorted(by: { $0.newestDate < $1.newestDate }) {
            guard session.newestDate < cutoff || total > maximumBytes else { break }
            for file in session.files { try? FileManager.default.removeItem(at: file) }
            total -= session.bytes
        }
    }

    private static let fileKeys: Set<URLResourceKey> = [
        .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey,
    ]

    private func files() -> [(file: URL, base: URL)] {
        let urls = (try? FileManager.default.contentsOfDirectory(at: directory,
            includingPropertiesForKeys: Array(Self.fileKeys), options: [.skipsHiddenFiles])) ?? []
        return urls.compactMap { file in
            let name = file.lastPathComponent
            let suffix: String
            if name.hasSuffix(".metrics.jsonl") { suffix = ".metrics.jsonl" }
            else if name.hasSuffix(".summary.json") { suffix = ".summary.json" }
            else { return nil }
            guard let resource = try? file.resourceValues(forKeys: Self.fileKeys),
                  resource.isRegularFile == true, resource.isSymbolicLink != true else { return nil }
            return (file, directory.appendingPathComponent(String(name.dropLast(suffix.count))))
        }
    }

    private func summaries() -> [(summary: MetricsSessionSummary, base: URL)] {
        files().compactMap { file, base in
            guard file.pathExtension == "json", let summary = readSummary(at: file) else { return nil }
            return (summary, base)
        }
    }

    private func readSummary(at file: URL) -> MetricsSessionSummary? {
        guard let resource = try? file.resourceValues(forKeys: Self.fileKeys),
              resource.isRegularFile == true, resource.isSymbolicLink != true,
              let bytes = try? Data(contentsOf: file) else { return nil }
        return try? decoder.decode(MetricsSessionSummary.self, from: bytes)
    }

    private static func metricsURL(_ base: URL) -> URL { base.appendingPathExtension("metrics.jsonl") }
    private static func summaryURL(_ base: URL) -> URL { base.appendingPathExtension("summary.json") }

    private func baseURL(for sessionID: UUID) -> URL? {
        active[sessionID]?.base ?? summaries().first(where: { $0.summary.id == sessionID })?.base
    }
}

private struct MetricsAggregate {
    typealias Key = MetricsSessionSummary.MetricKey

    var nominalInterval = 1.0
    private var lastEngineTime: UInt64?
    private(set) var statistics: [Key: MetricStatistics] = [:]

    mutating func add(_ sample: MetricsSample) -> PerformanceMeasurement {
        let result = PerformanceMeasurement(sample, previousEngineTime: lastEngineTime,
                                            nominalInterval: nominalInterval)
        if let engine = sample.engine { lastEngineTime = engine.t }
        for (key, value) in result.values {
            if statistics[key] == nil {
                statistics[key] = MetricStatistics(value)
            } else {
                statistics[key]?.add(value, lowerIsWorse: key.lowerIsWorse)
            }
        }
        return result
    }
}
