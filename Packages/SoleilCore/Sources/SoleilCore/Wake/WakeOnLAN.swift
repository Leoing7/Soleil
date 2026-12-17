import Darwin
import Foundation

public enum WakeError: LocalizedError, Equatable, Sendable {
    case invalidOptions(ValidationIssue)
    case localNetworkDenied
    case notLocalIPv4
    case arpUnavailable
    case socket(Int32)

    public var errorDescription: String? {
        switch self {
        case .invalidOptions(let issue): return issue.message
        case .localNetworkDenied: return "没有本地网络权限"
        case .notLocalIPv4: return "只能读取同一局域网内 IPv4 主机的 MAC 地址"
        case .arpUnavailable: return "无法读取本地 ARP 缓存。请手动填写设备的 MAC 地址。"
        case .socket(let code): return "本地网络操作失败（\(POSIXErrorCode(rawValue: code).map { POSIXError($0).localizedDescription } ?? String(code))）"
        }
    }

    static func networkError(_ code: Int32) -> Self {
        code == EACCES || code == EPERM ? .localNetworkDenied : .socket(code)
    }
}

public enum WakeOnLAN {
    public static func send(options: WakeOptions) async throws {
        try Task.checkCancellation()
        if let issue = options.validationIssues(requireMAC: true).first {
            throw WakeError.invalidOptions(issue)
        }
        guard let mac = options.macAddress else { throw WakeError.invalidOptions(.invalidWakeMAC) }
        guard let address = IPv4Address(parsing: options.broadcast) else {
            throw WakeError.invalidOptions(.invalidWakeBroadcast)
        }

        let subnets = address == .limitedBroadcast ? (try? LocalIPv4Subnet.active()) ?? [] : []
        let destinations = Self.destinations(for: address, subnets: subnets)
        let packet = MagicPacket.data(for: mac)
        var sent = false
        var failure: WakeError?
        for attempt in 0..<3 {
            for destination in destinations {
                try Task.checkCancellation()
                do {
                    try send(packet, to: destination, port: UInt16(options.port))
                    sent = true
                } catch {
                    if failure == nil || error == .localNetworkDenied { failure = error }
                }
            }
            if attempt < 2 { try await Task.sleep(for: .milliseconds(200)) }
        }
        if !sent, let failure { throw failure }
    }

    static func destinations(for address: IPv4Address, subnets: [LocalIPv4Subnet]) -> [WakeDestination] {
        let configured = WakeDestination(address: address, interfaceIndex: 0)
        guard address == .limitedBroadcast else { return [configured] }
        var seen = Set([configured])
        return [configured] + subnets.compactMap { subnet in
            subnet.broadcast.map { WakeDestination(address: $0, interfaceIndex: subnet.interfaceIndex) }
        }.filter { seen.insert($0).inserted }
    }

    private static func send(_ packet: Data, to destination: WakeDestination, port: UInt16) throws(WakeError) {
        let socket = try WakeUDPSocket.open()
        defer { close(socket) }
        var enablesBroadcast: Int32 = 1
        guard setsockopt(socket, SOL_SOCKET, SO_BROADCAST, &enablesBroadcast,
                         socklen_t(MemoryLayout<Int32>.size)) == 0 else { throw WakeError.networkError(errno) }
        if destination.interfaceIndex != 0 {
            // Distinct interfaces may have the same directed broadcast address.
            var index = destination.interfaceIndex
            guard setsockopt(socket, IPPROTO_IP, IP_BOUND_IF, &index,
                             socklen_t(MemoryLayout<UInt32>.size)) == 0 else { throw WakeError.networkError(errno) }
        }
        try WakeUDPSocket.send(packet, on: socket, to: destination.address, port: port)
    }
}

struct WakeDestination: Hashable {
    let address: IPv4Address
    let interfaceIndex: UInt32
}

enum WakeUDPSocket {
    static func open() throws(WakeError) -> Int32 {
        let socket = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard socket >= 0 else { throw WakeError.networkError(errno) }
        return socket
    }

    static func send(_ data: Data, on socket: Int32, to destination: IPv4Address, port: UInt16) throws(WakeError) {
        var address = destination.socketAddress(port: port)
        let sent = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketAddress in
                data.withUnsafeBytes { bytes in
                    sendto(socket, bytes.baseAddress, bytes.count, MSG_DONTWAIT, socketAddress,
                           socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
        if sent < 0 { throw WakeError.networkError(errno) }
        guard sent == data.count else { throw WakeError.socket(EIO) }
    }
}


extension WakeOnLAN {
    /// Periodic checks after a manual wake. This can run with the library in the background.
    public static func pollForReply(_ target: ReachabilityTarget, until deadline: ContinuousClock.Instant,
                                    probe: RouteResolver.TargetProbe = {
                                        await $0.probe(timeout: $1) ?? .otherError
                                    }) async -> Bool {
        guard target.tcpEndpoint != nil else { return false }
        while !Task.isCancelled {
            let remaining = ContinuousClock.now.duration(to: deadline)
            guard remaining > .zero else { break }
            let result = await probe(target, min(.seconds(2), remaining))
            guard !Task.isCancelled, result != .cancelled else { break }
            if result.isReachable { return true }
            do { try await Task.sleep(for: min(.seconds(3), remaining)) } catch { break }
        }
        return false
    }
}
