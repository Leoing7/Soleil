import Darwin
import Foundation

struct IPv4Address: Hashable, CustomStringConvertible {
    static let limitedBroadcast = Self(hostOrder: .max)

    let hostOrder: UInt32

    init(hostOrder: UInt32) {
        self.hostOrder = hostOrder
    }

    init?(parsing text: String) {
        let text = text.trimmingCharacters(in: .whitespaces)
        guard !text.utf8.contains(0) else { return nil }
        var address = in_addr()
        guard inet_pton(AF_INET, text, &address) == 1 else { return nil }
        self.init(hostOrder: UInt32(bigEndian: address.s_addr))
    }

    init?(socketAddress: UnsafePointer<sockaddr>?) {
        guard let socketAddress, socketAddress.pointee.sa_family == AF_INET,
              let offset = MemoryLayout<sockaddr_in>.offset(of: \.sin_addr) else { return nil }
        // Darwin getifaddrs omits trailing zero bytes from IPv4 netmask socket addresses.
        let count = min(Int(socketAddress.pointee.sa_len) - offset, MemoryLayout<in_addr>.size)
        guard count >= 0 else { return nil }
        let bytes = UnsafeRawBufferPointer(start: UnsafeRawPointer(socketAddress) + offset, count: count)
        var address = in_addr()
        withUnsafeMutableBytes(of: &address) { $0.copyBytes(from: bytes) }
        self.init(hostOrder: UInt32(bigEndian: address.s_addr))
    }

    var description: String {
        [24, 16, 8, 0].map { String((hostOrder >> $0) & 0xff) }.joined(separator: ".")
    }

    func socketAddress(port: UInt16) -> sockaddr_in {
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = hostOrder.bigEndian
        return address
    }
}

struct LocalIPv4Subnet {
    let address: IPv4Address
    let netmask: IPv4Address
    let interfaceIndex: UInt32

    private var network: UInt32 { address.hostOrder & netmask.hostOrder }
    private var hostMask: UInt32 { ~netmask.hostOrder }

    var broadcast: IPv4Address? {
        guard hostMask > 1 else { return nil } // /31 and /32 have no directed broadcast.
        return IPv4Address(hostOrder: network | hostMask)
    }

    func containsPeer(_ peer: IPv4Address) -> Bool {
        guard let broadcast else { return false }
        return peer.hostOrder > network && peer.hostOrder < broadcast.hostOrder && peer != address
    }

    static func active() throws -> [Self] {
        var interfaces: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&interfaces) == 0 else { throw WakeError.socket(errno) }
        guard let interfaces else { return [] }
        defer { freeifaddrs(interfaces) }

        let required = UInt32(IFF_UP | IFF_RUNNING | IFF_BROADCAST)
        return sequence(first: interfaces, next: { $0.pointee.ifa_next }).compactMap { entry in
            let interface = entry.pointee
            guard interface.ifa_flags & required == required,
                  interface.ifa_flags & UInt32(IFF_LOOPBACK | IFF_POINTOPOINT) == 0,
                  let address = IPv4Address(socketAddress: interface.ifa_addr),
                  let netmask = IPv4Address(socketAddress: interface.ifa_netmask) else { return nil }
            let interfaceIndex = if_nametoindex(interface.ifa_name)
            guard interfaceIndex != 0 else { return nil }
            return Self(address: address, netmask: netmask, interfaceIndex: interfaceIndex)
        }
    }
}
