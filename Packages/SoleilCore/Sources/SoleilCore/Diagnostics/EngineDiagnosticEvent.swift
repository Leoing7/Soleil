import Foundation

public struct MetricsEventRateLimiter: Sendable {
    private var times: [MetricsEvent.Kind: [Date]] = [:]

    public init() {}

    public mutating func allows(_ event: MetricsEvent) -> Bool {
        guard event.kind == .warning || event.kind == .error else { return true }
        var recent = times[event.kind, default: []].filter { event.time.timeIntervalSince($0) < 60 }
        guard recent.count < 10 else { return false }
        recent.append(event.time)
        times[event.kind] = recent
        return true
    }
}

public enum EngineDiagnosticEvent {
    /// Lines FreeRDP logs as WARN or ERROR that say nothing about the session: the build banner, a codec
    /// without a NEON version, a certificate field it cannot print, and a scroll the server cannot take.
    static let harmless = [
        "[log_build_warn]",
        "[nsc_init_neon_int]",
        "ASN1_STRING_to_UTF8() failed",
        "no horizontal mouse wheel supported",
    ]

    /// Finds WLog severity and maps its logger to a fixed category.
    /// Message text never enters the diagnostic stream.
    public static func parse(_ line: String, time: Date = Date()) -> MetricsEvent? {
        if harmless.contains(where: { line.contains($0) }) { return nil }
        // WLog prefixes are [timestamp] [pid:thread] [LEVEL][logger].
        let fields = line.prefix(240).split(separator: "]", maxSplits: 4, omittingEmptySubsequences: false)
        for offset in [2, 0] where fields.count > offset + 1 {
            let severity = fields[offset].trimmingCharacters(in: .whitespaces)
            let kind: MetricsEvent.Kind
            switch severity {
            case "[WARN": kind = .warning
            case "[ERROR": kind = .error
            default: continue
            }
            let logger = fields[offset + 1].trimmingCharacters(in: .whitespaces)
            guard logger.hasPrefix("[com.freerdp.") || logger.hasPrefix("[com.winpr.") else { continue }
            let category: String
            if logger.hasPrefix("[com.freerdp.core.transport") || logger.hasPrefix("[com.freerdp.core.tcp") {
                category = "transport"
            } else if logger.hasPrefix("[com.freerdp.gdi") || logger.hasPrefix("[com.freerdp.codec")
                        || logger.hasPrefix("[com.freerdp.channels.rdpgfx") {
                category = "graphics"
            } else if logger.hasPrefix("[com.freerdp.channels.rdpsnd") || logger.hasPrefix("[com.freerdp.channels.audin") {
                category = "audio"
            } else if logger.hasPrefix("[com.freerdp.channels.rdpdr") || logger.hasPrefix("[com.freerdp.channels.rdpecam") {
                category = "devices"
            } else if logger.hasPrefix("[com.winpr.sspi") || logger.hasPrefix("[com.freerdp.core.nla")
                        || logger.hasPrefix("[com.freerdp.crypto") {
                category = "security"
            } else {
                category = "engine"
            }
            return MetricsEvent(time: time, kind: kind, detail: category)
        }
        return nil
    }
}
