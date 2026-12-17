import Darwin
import Foundation

/// "扫描本网段". Runs only when the user asks: ports 3389 and 22 on this Mac's IPv4
/// networks, each narrowed to the /24 around this Mac, 64 connections at a time, 300 ms each.
/// A probe opens and closes a TCP connection and sends nothing.
public enum SubnetScan {
    public static let ports = [ConnectionProfile.defaultPort, 22]
    public static let concurrency = 64
    public static let timeout: Duration = .milliseconds(300)
    /// Never more than a /24 per network.
    static let narrowestMask: UInt32 = 0xFFFF_FF00

    /// The addresses to try, this Mac's own excluded. `interfaces` limits it to those
    /// interface indexes (Wi-Fi and Ethernet, not VPNs).
    public static func targets(interfaces: Set<UInt32>? = nil) -> [String] {
        let subnets = ((try? LocalIPv4Subnet.active()) ?? []).filter { interfaces?.contains($0.interfaceIndex) ?? true }
        var seen = Set<UInt32>()
        return subnets.flatMap { hosts(address: $0.address, netmask: $0.netmask) }
            .filter { seen.insert($0.hostOrder).inserted }
            .map(\.description)
    }

    static func hosts(address: IPv4Address, netmask: IPv4Address) -> [IPv4Address] {
        let mask = netmask.hostOrder | narrowestMask
        let network = address.hostOrder & mask
        let broadcast = network | ~mask
        guard broadcast > network + 1 else { return [] }
        return (network + 1..<broadcast).filter { $0 != address.hostOrder }.map(IPv4Address.init(hostOrder:))
    }

    /// Probes every target and port; `found` gets each open one. Returns when done or cancelled.
    public static func run(_ targets: [String], progress: @escaping @Sendable (Int, Int) async -> Void,
                           found: @escaping @Sendable (String, Int) async -> Void) async {
        let jobs = targets.flatMap { host in ports.map { (host, $0) } }
        var next = 0
        var done = 0
        await withTaskGroup(of: (String, Int, Bool).self) { group in
            func addJob() {
                guard next < jobs.count, !Task.isCancelled else { return }
                let (host, port) = jobs[next]
                next += 1
                group.addTask {
                    (host, port, await TCPProbe.probe(host: host, port: port, timeout: timeout).isReachable)
                }
            }
            for _ in 0..<concurrency { addJob() }
            while let (host, port, open) = await group.next() {
                done += 1
                if open { await found(host, port) }
                if done % 32 == 0 || done == jobs.count { await progress(done, jobs.count) }
                addJob()
            }
        }
    }
}

extension ARPTable {
    /// MACs this Mac already knows for `hosts` (one `arp -an`; nothing is sent).
    public static func cachedMACs(for hosts: [String]) async -> [String: MACAddress] {
        let addresses = hosts.compactMap { IPv4Address(parsing: $0) }
        guard !addresses.isEmpty else { return [:] }
        let output: String = await withCheckedContinuation { reply in
            DispatchQueue.global(qos: .utility).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/usr/sbin/arp")
                process.arguments = ["-an"]
                process.standardInput = FileHandle.nullDevice
                let pipe = Pipe()
                process.standardOutput = pipe
                process.standardError = FileHandle.nullDevice
                do {
                    try process.run()
                    let data = pipe.fileHandleForReading.readDataToEndOfFile()
                    process.waitUntilExit()
                    reply.resume(returning: String(decoding: data, as: UTF8.self))
                } catch {
                    reply.resume(returning: "")
                }
            }
        }
        var result: [String: MACAddress] = [:]
        for address in addresses {
            if let mac = parse(output, for: address) { result[address.description] = mac }
        }
        return result
    }
}
