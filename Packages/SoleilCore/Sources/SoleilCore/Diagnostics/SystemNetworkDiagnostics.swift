import Foundation

enum SystemNetworkDiagnostics {
    struct Result: Sendable {
        let lines: [String]
        let events: [MetricsRecord]

        static let empty = Self(lines: ["没有匹配的系统网络日志。"], events: [])
    }

    static func collect(profile: ConnectionProfile, session: MetricsSessionReference?, endedAt: Date,
                        records: [MetricsRecord]) async -> Result {
        guard let session, session.startedAt <= endedAt else { return .empty }
        return await collect(profile: profile, start: session.startedAt.addingTimeInterval(-120),
                             end: endedAt.addingTimeInterval(120), records: records)
    }

    static func collect(profile: ConnectionProfile, start: Date, end: Date,
                        records: [MetricsRecord]) async -> Result {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd HH:mm:ss"
        let predicate = #"process == "configd" OR (process == "kernel" AND eventMessage CONTAINS[c] "tcp_connection_summary")"#
        guard let output = await DiagnosticProcess.run(URL(fileURLWithPath: "/usr/bin/log"),
            ["show", "--style", "ndjson", "--start", format.string(from: start), "--end", format.string(from: end),
             "--predicate", predicate], timeout: .seconds(5), maxBytes: 2_000_000), output.status == 0 else {
            return Result(lines: ["系统日志不可用，或未能在查询限时内读取。"], events: [])
        }
        return project(output.text, for: profile, records: records, in: start...end)
    }

    private struct Entry: Decodable {
        let timestamp: String
        let processImagePath: String
        let eventMessage: String
    }

    static func project(_ raw: String, for profile: ConnectionProfile, records: [MetricsRecord],
                        in range: ClosedRange<Date>) -> Result {
        var interfaces = Set<String>()
        for record in records {
            if case .sample(let sample) = record, let name = sample.network?.interfaceName,
               MetricsRedaction.isInterfaceName(name) { interfaces.insert(name) }
        }
        let endpoints: [(String, Int)]
        if profile.tunnel.enabled {
            endpoints = [(profile.tunnel.host, profile.tunnel.port ?? 22)]
        } else {
            endpoints = [(profile.host, profile.port)]
        }
        let targets = endpoints.compactMap { rawHost, port -> (String, Int)? in
            guard let host = DiagnosticEndpoint.normalizedHost(rawHost), DiagnosticEndpoint.isIP(host),
                  (1...65535).contains(port), host != "127.0.0.1", host != "::1" else { return nil }
            return (host.lowercased(), port)
        }
        let fallback = DateFormatter()
        fallback.locale = Locale(identifier: "en_US_POSIX")
        fallback.dateFormat = "yyyy-MM-dd HH:mm:ss.SSSSSSZ"
        let decoder = JSONDecoder()
        var lines: [String] = []
        var events: [MetricsRecord] = []
        for line in raw.split(whereSeparator: \.isNewline) where line.utf8.count < 65_536 {
            guard let entry = try? decoder.decode(Entry.self, from: Data(line.utf8)),
                  let time = DiagnosticsArchive.parseStamp(entry.timestamp) ?? fallback.date(from: entry.timestamp),
                  range.contains(time) else { continue }
            let message = entry.eventMessage.lowercased()
            let stamp = DiagnosticsArchive.stamp(time)
            switch URL(fileURLWithPath: entry.processImagePath).lastPathComponent {
            case "configd":
                let tokens = message.split(whereSeparator: { !$0.isASCII || (!$0.isLetter && !$0.isNumber) })
                guard let interface = interfaces.sorted().first(where: { tokens.contains(Substring($0)) }) else { continue }
                let kind: String
                if message.contains("link down") || message.contains("link inactive") || message.contains("detach") {
                    kind = "offline"
                } else if message.contains("link up") || message.contains("link active") || message.contains("attach") {
                    kind = "online"
                } else { continue }
                lines.append("\(stamp) configd \(interface) \(kind)")
                events.append(.event(MetricsEvent(time: time, kind: .networkChange, detail: kind)))
            case "kernel":
                guard message.contains("tcp_connection_summary"),
                      targets.contains(where: { containsEndpoint($0.0, port: $0.1, in: message) }) else { continue }
                lines.append("\(stamp) kernel tcp_connection_summary")
            default: continue
            }
        }
        return lines.isEmpty ? .empty : Result(lines: lines, events: events)
    }

    private static func containsEndpoint(_ host: String, port: Int, in message: String) -> Bool {
        let literal = NSRegularExpression.escapedPattern(for: host)
        return message.range(of: #"(?<![0-9a-z:.])(?:\["# + literal + #"\]|"# + literal +
            #")[:.]"# + String(port) + #"(?![0-9a-z:.])"#, options: .regularExpression) != nil
    }
}

extension DiagnosticsAnalyzer {
    /// Adds only time- and interface-matched system events to the requested failure window.
    public static func analyzeFailure(profile: ConnectionProfile, records: [MetricsRecord],
                                      reason: MetricsDisconnectReason, endedAt: Date,
                                      bandwidthLimitMbps: Double? = nil) async -> [DiagnosticFinding] {
        let start = endedAt.addingTimeInterval(-DiagnosticsThresholds.disconnectWindow)
        let local = await SystemNetworkDiagnostics.collect(profile: profile, start: start, end: endedAt,
                                                            records: records)
        return analyze(records: records + local.events, disconnectReason: reason, endedAt: endedAt,
                       bandwidthLimitMbps: bandwidthLimitMbps)
    }
}
