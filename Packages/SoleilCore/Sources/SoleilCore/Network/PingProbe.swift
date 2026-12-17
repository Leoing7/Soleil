import Foundation

/// One ICMP echo through the system `ping`. Preferred over a TCP handshake for live latency: proxy apps in TUN
/// mode (Clash and the like) complete TCP handshakes on this Mac, so a handshake can read about 1 ms however
/// far the server is.
public enum PingProbe {
    static let pingPath = "/sbin/ping"

    static func arguments(host: String, timeout: Duration) -> [String] {
        let milliseconds = max(100, Int(timeout.components.seconds * 1_000
            + timeout.components.attoseconds / 1_000_000_000_000_000))
        return ["-n", "-q", "-c", "1", "-W", String(milliseconds), host]
    }

    /// The round trip from `ping -q` output ("round-trip min/avg/max/stddev = 5.388/5.388/5.388/0.000 ms").
    static func parse(_ output: String) -> Double? {
        guard let line = output.split(separator: "\n").first(where: { $0.contains("min/avg/max") }),
              let equals = line.firstIndex(of: "=") else { return nil }
        let values = line[line.index(after: equals)...].trimmingCharacters(in: .whitespaces).split(separator: "/")
        guard values.count >= 2, let average = Double(values[1]), average.isFinite, average >= 0 else { return nil }
        return average
    }

    /// Milliseconds, or nil when there was no reply.
    public static func probe(host: String, timeout: Duration = .seconds(2)) async -> Double? {
        guard !host.isEmpty, !host.hasPrefix("-") else { return nil }
        let arguments = arguments(host: host, timeout: timeout)
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: pingPath)
                process.arguments = arguments
                let output = Pipe()
                process.standardOutput = output
                process.standardError = FileHandle.nullDevice
                guard (try? process.run()) != nil else { return continuation.resume(returning: nil) }
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                continuation.resume(returning: process.terminationStatus == 0
                    ? parse(String(decoding: data, as: UTF8.self)) : nil)
            }
        }
    }
}
