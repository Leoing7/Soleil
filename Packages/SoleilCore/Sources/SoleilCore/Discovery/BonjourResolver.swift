import dnssd
import Foundation

/// A Bonjour service's host name and port (an mDNS query; nothing is connected), and
/// the IPv4 addresses of a host name.
public enum BonjourResolver {
    public struct Service: Equatable, Sendable {
        /// `Mac-mini.local.`
        public var host: String
        public var port: Int
    }

    public static func resolve(name: String, type: String, domain: String = "local.", interfaceIndex: UInt32 = 0,
                               timeout: Duration = .seconds(3)) async -> Service? {
        await withCheckedContinuation { continuation in
            let request = ResolveRequest(continuation)
            request.queue.async { request.start(name: name, type: type, domain: domain, interfaceIndex: interfaceIndex) }
            let seconds = Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18
            request.queue.asyncAfter(deadline: .now() + seconds) { request.finish(nil) }
        }
    }

    /// Through the system resolver, which answers `.local` names with mDNS.
    public static func ipv4Addresses(of host: String) async -> [String] {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                var hints = addrinfo()
                hints.ai_family = AF_INET
                hints.ai_socktype = SOCK_STREAM
                var list: UnsafeMutablePointer<addrinfo>?
                guard getaddrinfo(host, nil, &hints, &list) == 0, let list else {
                    continuation.resume(returning: [])
                    return
                }
                defer { freeaddrinfo(list) }
                var addresses: [String] = []
                for entry in sequence(first: list, next: { $0.pointee.ai_next }) {
                    if let address = IPv4Address(socketAddress: entry.pointee.ai_addr)?.description,
                       !addresses.contains(address) {
                        addresses.append(address)
                    }
                }
                continuation.resume(returning: addresses)
            }
        }
    }
}

/// One `DNSServiceResolve`, finished exactly once (answer, error or timeout), always on `queue`.
private final class ResolveRequest: @unchecked Sendable {
    let queue = DispatchQueue(label: "io.github.leoing7.soleil.bonjour-resolve")
    private var continuation: CheckedContinuation<BonjourResolver.Service?, Never>?
    private var reference: DNSServiceRef?

    init(_ continuation: CheckedContinuation<BonjourResolver.Service?, Never>) {
        self.continuation = continuation
    }

    func start(name: String, type: String, domain: String, interfaceIndex: UInt32) {
        // Kept alive by the retain below until `finish`.
        let context = Unmanaged.passRetained(self).toOpaque()
        var reference: DNSServiceRef?
        let error = DNSServiceResolve(&reference, 0, interfaceIndex, name, type, domain, { _, _, _, error, _, host, port, _, _, context in
            guard let context else { return }
            let request = Unmanaged<ResolveRequest>.fromOpaque(context).takeUnretainedValue()
            guard error == kDNSServiceErr_NoError, let host else {
                request.finish(nil)
                return
            }
            request.finish(BonjourResolver.Service(host: String(cString: host), port: Int(UInt16(bigEndian: port))))
        }, context)
        guard error == kDNSServiceErr_NoError, let reference else {
            Unmanaged<ResolveRequest>.fromOpaque(context).release()
            finish(nil)
            return
        }
        self.reference = reference
        DNSServiceSetDispatchQueue(reference, queue)
    }

    func finish(_ service: BonjourResolver.Service?) {
        guard let continuation else { return }
        self.continuation = nil
        if let reference {
            DNSServiceRefDeallocate(reference)
            self.reference = nil
            Unmanaged.passUnretained(self).release()
        }
        continuation.resume(returning: service)
    }
}
