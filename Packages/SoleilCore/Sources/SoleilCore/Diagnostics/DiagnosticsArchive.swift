import Darwin
import Foundation
import Network

public struct DiagnosticArchiveMetadata: Sendable {
    public var appVersion: String
    public var engineVersion: String
    public var appCommit: String?
    public var engineCommit: String?
    public var osVersion: OperatingSystemVersion
    public var model: String
    public var engineSource: EngineSource
    public var retentionDays: Int
    public var reachabilityEnabled: Bool

    public init(appVersion: String, engineVersion: String, appCommit: String? = nil, engineCommit: String? = nil,
                osVersion: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion,
                model: String, engineSource: EngineSource, retentionDays: Int, reachabilityEnabled: Bool) {
        self.appVersion = appVersion
        self.engineVersion = engineVersion
        self.appCommit = appCommit
        self.engineCommit = engineCommit
        self.osVersion = osVersion
        self.model = model
        self.engineSource = engineSource
        self.retentionDays = retentionDays
        self.reachabilityEnabled = reachabilityEnabled
    }
}

public struct DiagnosticArchiveInput: Sendable {
    public let profile: ConnectionProfile
    public let session: MetricsSessionReference?
    public let summary: MetricsSessionSummary?
    public let records: [MetricsRecord]
    public let logURL: URL?
    public let tunnelLogURL: URL?
    public let bundledEngineURL: URL?
    public let metadata: DiagnosticArchiveMetadata

    public init(profile: ConnectionProfile, session: MetricsSessionReference? = nil,
                summary: MetricsSessionSummary? = nil, records: [MetricsRecord] = [], logURL: URL? = nil,
                tunnelLogURL: URL? = nil, bundledEngineURL: URL? = nil, metadata: DiagnosticArchiveMetadata) {
        self.profile = profile
        self.session = session
        self.summary = summary
        self.records = records
        self.logURL = logURL
        self.tunnelLogURL = tunnelLogURL
        self.bundledEngineURL = bundledEngineURL
        self.metadata = metadata
    }
}

public enum DiagnosticArchiveError: LocalizedError {
    case compression, destination

    public var errorDescription: String? {
        switch self {
        case .compression: "无法生成诊断包。"
        case .destination: "无法将诊断包写入“下载”文件夹。"
        }
    }
}

public enum DiagnosticsArchive {
    /// A local-only export. Only the typed projections reach disk or the ZIP.
    public static func export(_ input: DiagnosticArchiveInput, to destination: URL,
                              hideAddresses: Bool = true, now: Date = Date()) async throws -> URL {
        try Task.checkCancellation()
        let files = FileManager.default
        let staging = destination.appendingPathComponent(".soleil-diagnostic-\(UUID().uuidString)", isDirectory: true)
        do {
            try files.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        } catch { throw DiagnosticArchiveError.destination }
        defer { try? files.removeItem(at: staging) }
        let contents = staging.appendingPathComponent("contents", isDirectory: true)
        try files.createDirectory(at: contents, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])

        let session = input.session ?? input.summary?.session
        let endedAt = input.summary?.endedAt ?? now
        let records = input.records.map(MetricsRedaction.record)
        let activeRoute = session?.routeID.flatMap { id in input.profile.routes.first { $0.id == id } }
        let networkProfile = activeRoute?.applying(to: input.profile) ?? input.profile
        let network = await SystemNetworkDiagnostics.collect(profile: networkProfile, session: session,
                                                              endedAt: endedAt, records: records)
        let build: String?
        if input.metadata.engineSource == .bundled, let executable = input.bundledEngineURL,
           let output = await DiagnosticProcess.run(executable, ["/buildconfig"]), output.status == 0 {
            build = output.text
        } else {
            build = nil
        }
        try Task.checkCancellation()
        let artifact = try artifacts(input, hideAddresses: hideAddresses, now: now, network: network, build: build)
        for (name, data) in artifact {
            try data.write(to: contents.appendingPathComponent(name), options: .atomic)
        }
        let archive = staging.appendingPathComponent("archive.zip")
        let ditto = URL(fileURLWithPath: "/usr/bin/ditto")
        guard let result = await DiagnosticProcess.run(ditto, ["-c", "-k", "--norsrc", contents.path, archive.path],
                                                       timeout: .seconds(15)), result.status == 0 else {
            try Task.checkCancellation()
            throw DiagnosticArchiveError.compression
        }
        try Task.checkCancellation()
        try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: archive.path)
        let localDate = DateFormatter()
        localDate.locale = Locale(identifier: "en_US_POSIX")
        localDate.timeZone = .current
        localDate.dateFormat = "yyyy-MM-dd"
        let base = "Soleil-Diagnostics-\(localDate.string(from: now))"
        for index in 1...10_000 {
            let suffix = index == 1 ? "" : " (\(index))"
            let target = destination.appendingPathComponent("\(base)\(suffix).zip")
            // Both paths are on the same volume. Publish the finished ZIP without replacing an existing file.
            if renamex_np(archive.path, target.path, UInt32(RENAME_EXCL)) == 0 { return target }
            if errno != EEXIST { throw DiagnosticArchiveError.destination }
        }
        throw DiagnosticArchiveError.destination
    }

    static func artifacts(_ input: DiagnosticArchiveInput, hideAddresses: Bool, now: Date,
                          network: SystemNetworkDiagnostics.Result = .empty,
                          build: String? = nil) throws -> [String: Data] {
        let sanitized = input.records.map(MetricsRedaction.record)
        let session = input.session ?? input.summary?.session
        let tunnelLog = projectLog(input.tunnelLogURL, isTunnel: true)
        let end = input.summary?.endedAt ?? now
        let sshEvents = tunnelLog.compactMap { entry -> MetricsRecord? in
            guard let time = entry.time,
                  entry.kind == "ssh-timeout" || entry.kind == "ssh-reset" else { return nil }
            return .event(MetricsEvent(time: time, kind: .error, detail: entry.kind))
        }
        let findings = DiagnosticsAnalyzer.analyze(records: sanitized + network.events + sshEvents,
                                                   disconnectReason: input.summary?.disconnectReason,
                                                   endedAt: input.summary?.endedAt)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        encoder.outputFormatting = [.sortedKeys]
        var lines = Data()
        for record in sanitized {
            lines.append(try encoder.encode(record))
            lines.append(0x0A)
        }

        let selectedName = session.flatMap { session in
            safeRouteName(session.routeName, id: session.routeID, routes: input.profile.routes, hideAddresses: hideAddresses)
        }
        let safeSummary = Summary(session: session.map { ExportSession($0, routeName: selectedName) }, endedAt: input.summary?.endedAt,
                                  durationSeconds: input.summary?.durationSeconds,
                                  exitCode: input.summary?.disconnectReason.code,
                                  exitKind: input.summary?.disconnectReason.kind,
                                  reconnectCount: input.summary?.reconnectCount, statistics: input.summary?.statistics)
        let info = input.metadata
        let platform = "\(info.osVersion.majorVersion).\(info.osVersion.minorVersion).\(info.osVersion.patchVersion)"
        let configuration = safeConfiguration(input.profile, hideAddresses: hideAddresses)
        let timeline = sanitized.compactMap { record -> String? in
            guard case .event(let event) = record else { return nil }
            return "- \(stamp(event.time)) \(event.kind.rawValue)\(event.detail.map { " " + $0 } ?? "")"
        }.suffix(100).joined(separator: "\n")
        let conclusions = findings.map {
            "- **\($0.title)**。\($0.detail) \($0.suggestion) " +
                $0.evidence.prefix(3).map(stamp).joined(separator: "、")
        }.joined(separator: "\n")
        let markdown = """
        # Soleil 诊断摘要

        - App \(version(info.appVersion)) · 提交 \(commit(info.appCommit))
        - FreeRDP \(version(info.engineVersion)) · 提交 \(commit(info.engineCommit))
        - macOS \(platform) · 机型 \(safeModel(info.model))
        - 路线 \(selectedName.map(markdownLiteral) ?? session?.route.rawValue ?? (input.profile.tunnel.enabled ? "sshTunnel" : "direct"))
        - 截至 \(stamp(end))

        ## 连接配置

        \(configuration)

        ## 诊断结论

        \(conclusions.isEmpty ? "所选数据未触发诊断规则。" : conclusions)

        ## 时间线

        \(timeline.isEmpty ? "没有会话事件。" : timeline)

        日志只保留已识别的类别、时间和数字字段。
        """
        let settings = ["engineSource": info.engineSource.rawValue,
                        "metricsRetentionDays": String(info.retentionDays),
                        "showsDeviceReachability": String(info.reachabilityEnabled)]
        return [
            "summary.md": Data(markdown.utf8),
            "metrics.jsonl": lines,
            "summary.json": try encoder.encode(safeSummary),
            "session.log": Data(render(projectLog(input.logURL, isTunnel: false), empty: "没有可导出的会话日志事件。").utf8),
            "tunnel.log": Data(render(tunnelLog, empty: "没有可导出的 SSH 日志事件。").utf8),
            "system-network.log": Data(network.lines.joined(separator: "\n").utf8),
            "buildconfig.txt": Data(buildOptions(build).utf8),
            "settings.json": try encoder.encode(settings),
        ]
    }

    private struct ExportSession: Encodable {
        let startedAt: Date
        let route: MetricsSessionReference.Route
        let troubleshooting: Bool
        let routeName: String?

        init(_ value: MetricsSessionReference, routeName: String?) {
            startedAt = value.startedAt
            route = value.route
            troubleshooting = value.troubleshooting
            self.routeName = routeName
        }
    }

    private struct Summary: Encodable {
        let session: ExportSession?
        let endedAt: Date?
        let durationSeconds: Double?
        let exitCode: Int?
        let exitKind: MetricsDisconnectReason.Kind?
        let reconnectCount: Int?
        let statistics: [MetricsSessionSummary.MetricKey: MetricStatistics]?
    }

    private struct ProjectedLine {
        let time: Date?
        let label: String
        let kind: String
    }

    private static func render(_ lines: [ProjectedLine], empty: String) -> String {
        guard !lines.isEmpty else { return empty }
        return lines.map { entry in
            [entry.time.map(stamp) ?? entry.label, entry.kind].filter { !$0.isEmpty }.joined(separator: " ")
        }.joined(separator: "\n")
    }

    private static func projectLog(_ url: URL?, isTunnel: Bool) -> [ProjectedLine] {
        guard let url,
              let handle = try? regularFile(url) else { return [] }
        defer { try? handle.close() }
        guard let length = try? handle.seekToEnd() else { return [] }
        try? handle.seek(toOffset: length > 1_000_000 ? length - 1_000_000 : 0)
        guard let bytes = try? handle.read(upToCount: 1_000_000) else { return [] }
        return String(decoding: bytes, as: UTF8.self).split(whereSeparator: \.isNewline)
            .compactMap { line in
                if isTunnel { return projectSSH(String(line)) }
                if let diagnostic = EngineDiagnosticEvent.parse(String(line)) {
                    return ProjectedLine(time: nil, label: logClock(line),
                                         kind: "\(diagnostic.kind.rawValue) \(diagnostic.detail ?? "engine")")
                }
                guard let event = FreeRDPEventParser.parse(String(line)) else { return nil }
                let kind: String
                switch event {
                case .connecting: kind = "connecting"
                case .connected(let width, let height): kind = "connected \(width ?? 0)×\(height ?? 0)"
                case .reconnecting(let attempt, let max, let delay): kind = "reconnecting \(attempt)/\(max) \(delay) ms"
                case .reconnected: kind = "reconnected"
                case .disconnected: kind = "disconnected"
                case .exit(let code, _, _): kind = "exit \(code) \(ExitCodeCatalog.tag(for: code) ?? "")"
                default: return nil
                }
                return ProjectedLine(time: nil, label: "", kind: kind)
            }
    }

    private static func regularFile(_ url: URL) throws -> FileHandle {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fd >= 0 else { throw DiagnosticArchiveError.destination }
        var status = stat()
        guard fstat(fd, &status) == 0, status.st_mode & S_IFMT == S_IFREG else {
            close(fd)
            throw DiagnosticArchiveError.destination
        }
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    private static func projectSSH(_ source: String) -> ProjectedLine? {
        var line = source
        var time: Date?
        if let separator = source.firstIndex(of: " "), let value = parseStamp(String(source[..<separator])) {
            time = value
            line = String(source[source.index(after: separator)...]).trimmingCharacters(in: .whitespaces)
        }
        let lower = line.lowercased()
        let kind: String
        if lower.hasPrefix("debug1: authenticated to") || lower.hasPrefix("authenticated to ") { kind = "ssh-authenticated" }
        else if lower.contains("host key verification failed") || lower.contains("remote host identification has changed") { kind = "ssh-host-key" }
        else if lower.contains("connection timed out") || lower.contains("operation timed out") { kind = "ssh-timeout" }
        else if lower.contains("connection reset") || lower.contains("broken pipe") { kind = "ssh-reset" }
        else if lower.contains("permission denied") { kind = "ssh-auth-failed" }
        else if lower.hasPrefix("debug1: connecting to ") { kind = "ssh-connecting" }
        else { return nil }
        return ProjectedLine(time: time, label: "", kind: kind)
    }

    private static func logClock(_ line: Substring) -> String {
        guard line.first == "[", let close = line.firstIndex(of: "]") else { return "" }
        let value = line.dropFirst()[..<close]
        return value.count <= 12 && value.utf8.allSatisfy { (48...57).contains($0) || $0 == 58 }
            ? String(value) : ""
    }

    private static func markdownLiteral(_ text: String) -> String {
        String(text.flatMap { character in
            "\\`[]<>|#*_!&".contains(character) ? ["\\", character] : [character]
        })
    }

    private static func safeRouteName(_ proposed: String?, id: UUID?, routes: [Route],
                                      hideAddresses: Bool) -> String? {
        guard let proposed, !proposed.isEmpty else { return nil }
        let index = id.flatMap { id in routes.firstIndex { $0.id == id } }
        if hideAddresses { return index.map { "route-\($0 + 1)" } ?? "route-selected" }
        guard proposed.utf8.count <= 128,
              !proposed.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { return nil }
        return proposed
    }

    private static func safeConfiguration(_ profile: ConnectionProfile, hideAddresses: Bool) -> String {
        var aliases: [String: String] = [:]
        var counts: [String: Int] = [:]
        func value(_ raw: String, kind: String, valid: (String) -> Bool) -> String {
            let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard valid(text) else { return "未提供" }
            guard hideAddresses else { return text }
            let key = kind == "ipv6" ? IPv6Address(text)?.rawValue.base64EncodedString() ?? text.lowercased()
                                     : text.lowercased()
            if let alias = aliases[key] { return alias }
            counts[kind, default: 0] += 1
            let alias = "\(kind)-\(counts[kind, default: 0])"
            aliases[key] = alias
            return alias
        }
        func address(_ text: String) -> String {
            guard let host = DiagnosticEndpoint.normalizedHost(text) else { return "未提供" }
            let kind = IPv4Address(parsing: host) != nil ? "ipv4" : (IPv6Address(host) != nil ? "ipv6" : "host")
            return value(host, kind: kind) { _ in true }
        }
        func user(_ text: String) -> String {
            value(text, kind: "user") {
                $0.utf8.count <= 128 && !$0.isEmpty && $0.unicodeScalars.allSatisfy {
                    CharacterSet.alphanumerics.contains($0) || ".-_@\\".unicodeScalars.contains($0)
                }
            }
        }
        let rdpUser = user(profile.username)
        let rdpConfiguration = if profile.routes.isEmpty {
            "- RDP 主机 \(address(profile.host)) · 端口 \(profile.port) · 用户 \(rdpUser)"
        } else {
            profile.routes.map { route in
                let label = safeRouteName(route.name, id: route.id, routes: profile.routes, hideAddresses: hideAddresses)
                    ?? route.mode.rawValue
                return "- RDP 路线 \(markdownLiteral(label)) · \(route.mode.rawValue) · 主机 \(address(route.host))"
                    + " · 端口 \(route.port) · 用户 \(rdpUser)"
            }.joined(separator: "\n")
        }
        let sshHost = address(profile.tunnel.host)
        let sshUser = user(profile.tunnel.username)
        let mac = profile.wake.macAddress.map { value($0.description, kind: "mac") { _ in true } } ?? "未提供"
        return """
        \(rdpConfiguration)
        - SSH 主机 \(sshHost) · 端口 \(profile.tunnel.port ?? 22) · 用户 \(sshUser)
        - SSH 隧道 \(profile.tunnel.enabled ? "开启" : "关闭") · 跳板配置 \(profile.tunnel.trimmedJumpHosts.isEmpty ? "无" : "已配置")
        - 唤醒 MAC \(mac)
        - 编码 \(profile.display.codec.rawValue) · 证书策略 \(profile.security.certificatePolicy.rawValue)
        """
    }

    private static func buildOptions(_ text: String?) -> String {
        let allowed: Set<Substring> = [
            "WITH_APPLE_VIDEOTOOLBOX", "WITH_CLIENT", "WITH_CLIENT_SDL3", "WITH_DEBUG_KBD", "WITH_DEBUG_TRANSPORT",
            "WITH_FFMPEG", "WITH_JANSSON_REQUIRED", "WITH_JPEG", "WITH_OPENSSL", "WITH_RDPEUDP", "WITH_SDL_LINK_SHARED",
            "WITH_SWSCALE", "WITH_WINPR_JSON", "CHANNEL_RDPECAM_CLIENT",
        ]
        let tokens = text?.split(whereSeparator: \.isWhitespace) ?? []
        let values = tokens.filter { token in
            let fields = token.split(separator: "=")
            return fields.count == 2 && allowed.contains(fields[0]) && ["ON", "OFF"].contains(fields[1])
        }
        return values.isEmpty ? "没有可导出的内置引擎编译选项。" : values.sorted().joined(separator: "\n")
    }

    private static func version(_ value: String) -> String {
        guard !value.isEmpty, value.utf8.count <= 24,
              value.utf8.allSatisfy({ (48...57).contains($0) || $0 == 46 }) else { return "未记录" }
        return value
    }

    private static func commit(_ value: String?) -> String {
        guard let value, (7...40).contains(value.utf8.count), value.utf8.allSatisfy({
            (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0)
        }) else { return "未记录" }
        return value
    }

    private static func safeModel(_ value: String) -> String {
        let parts = value.split(separator: ",")
        guard parts.count == 2, let variant = Int(parts[1]), variant >= 0,
              let prefix = ["MacBookPro", "MacBookAir", "MacBook", "Macmini", "MacPro", "iMacPro", "iMac",
                            "VirtualMac", "Mac"].first(where: { parts[0].hasPrefix($0) }),
              let generation = Int(parts[0].dropFirst(prefix.count)), generation >= 0 else { return "未记录" }
        return "\(prefix)\(generation),\(variant)"
    }

    static func stamp(_ date: Date) -> String {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return format.string(from: date)
    }

    static func parseStamp(_ value: String) -> Date? {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = format.date(from: value) { return date }
        format.formatOptions = [.withInternetDateTime]
        return format.date(from: value)
    }
}
