import Darwin
import Foundation

public enum ARPTable {
    public static func canLookup(host: String) -> Bool {
        guard let address = IPv4Address(parsing: host),
              let subnets = try? LocalIPv4Subnet.active() else { return false }
        return subnets.contains { $0.containsPeer(address) }
    }

    /// A zero-byte UDP datagram to the configured endpoint prompts the kernel to resolve its MAC.
    public static func mac(for host: String, port: Int) async throws -> MACAddress? {
        try Task.checkCancellation()
        guard let address = IPv4Address(parsing: host), canLookup(host: host) else {
            throw WakeError.notLocalIPv4
        }
        guard let port = UInt16(exactly: port), port != 0 else {
            throw WakeError.invalidOptions(.invalidPort)
        }

        let socket = try WakeUDPSocket.open()
        defer { close(socket) }
        try WakeUDPSocket.send(Data(), on: socket, to: address, port: port)

        // Address resolution happens asynchronously after sendto has queued the datagram.
        for attempt in 0..<6 {
            if attempt > 0 { try await Task.sleep(for: .milliseconds(200)) }
            let mac = try await readCache(for: address)
            try Task.checkCancellation()
            if let mac { return mac }
        }
        return nil
    }

    static func parse(_ output: String, for address: IPv4Address) -> MACAddress? {
        for line in output.split(whereSeparator: \.isNewline) {
            let fields = line.split(whereSeparator: \.isWhitespace)
            guard let at = fields.firstIndex(of: "at"), at > 0, at + 1 < fields.count,
                  fields[at - 1] == "(\(address))" else { continue }
            // macOS arp prints the octets without padding, e.g. 0:1:a:bc:de:f.
            let octets = fields[at + 1].split(separator: ":", omittingEmptySubsequences: false)
            guard octets.count == 6, octets.allSatisfy({ (1...2).contains($0.utf8.count) }) else { continue }
            let padded = octets.map { $0.utf8.count == 1 ? "0\($0)" : String($0) }.joined(separator: ":")
            if let mac = MACAddress(parsing: padded), mac.bytes.contains(where: { $0 != 0 }) { return mac }
        }
        return nil
    }

    static func result(from output: String, for address: IPv4Address, status: Int32, exited: Bool) throws -> MACAddress? {
        guard exited else { throw WakeError.arpUnavailable }
        if status == 0 { return parse(output, for: address) }
        // arp uses status 1 for both an absent entry and an unsuccessful route query.
        if status == 1, output.trimmingCharacters(in: .whitespacesAndNewlines) == "\(address) (\(address)) -- no entry" {
            return nil
        }
        throw WakeError.arpUnavailable
    }

    private static func readCache(for address: IPv4Address) async throws -> MACAddress? {
        try await withCheckedThrowingContinuation { reply in
            DispatchQueue.global(qos: .utility).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/usr/sbin/arp")
                process.arguments = ["-n", address.description]
                process.standardInput = FileHandle.nullDevice
                let output = Pipe()
                process.standardOutput = output
                process.standardError = output
                do {
                    try process.run()
                    let data = output.fileHandleForReading.readDataToEndOfFile()
                    process.waitUntilExit()
                    let mac = try result(from: String(decoding: data, as: UTF8.self), for: address,
                                         status: process.terminationStatus, exited: process.terminationReason == .exit)
                    reply.resume(returning: mac)
                } catch {
                    reply.resume(throwing: WakeError.arpUnavailable)
                }
            }
        }
    }
}
