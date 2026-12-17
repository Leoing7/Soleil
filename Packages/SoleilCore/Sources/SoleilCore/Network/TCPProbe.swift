import dnssd
import Foundation
import Network

public enum ProbeResult: Equatable, Sendable {
    case reachable(latencyMilliseconds: Int)
    case refused
    case timedOut
    case hostNotFound
    case localNetworkDenied
    case otherError
    case cancelled

    public var isReachable: Bool {
        if case .reachable = self { return true }
        return false
    }
}

/// Only touched on the probe queue.
private final class HandOver: @unchecked Sendable {
    var value = false
}

/// Tests one configured endpoint by opening and closing a TCP connection.
public enum TCPProbe {
    private static let queue = DispatchQueue(label: "io.github.leoing7.soleil.tcp-probe", qos: .utility)

    public static func probe(host: String, port: Int, timeout: Duration = .seconds(2)) async -> ProbeResult {
        await probe(host: host, port: port, timeout: timeout, exchange: nil)
    }

    /// Runs once the connection is up, talks to the server and reports the result itself (`RDPProbe`).
    typealias Exchange = @Sendable (NWConnection, _ finish: @escaping @Sendable (ProbeResult) -> Void) -> Void

    static func probe(host: String, port: Int, timeout: Duration, exchange: Exchange?) async -> ProbeResult {
        guard !Task.isCancelled else { return .cancelled }
        guard timeout > .zero else { return .timedOut }
        guard let rawPort = UInt16(exactly: port), rawPort != 0,
              let endpointPort = NWEndpoint.Port(rawValue: rawPort) else { return .otherError }

        var address = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if address.first == "[", address.last == "]" {
            address = String(address.dropFirst().dropLast())
        }
        guard !address.isEmpty, address.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              !address.contains("/") else { return .otherError }

        let parameters = NWParameters.tcp
        parameters.preferNoProxies = true
        let connection = NWConnection(host: NWEndpoint.Host(address), port: endpointPort, using: parameters)
        let (results, continuation) = AsyncStream<ProbeResult>.makeStream(bufferingPolicy: .bufferingOldest(1))
        let clock = ContinuousClock()
        let started = clock.now
        let handedOver = HandOver()
        connection.stateUpdateHandler = { [weak connection] state in
            let result: ProbeResult
            switch state {
            case .ready:
                if let exchange, let connection {
                    handedOver.value = true
                    exchange(connection) { result in
                        continuation.yield(result)
                        continuation.finish()
                        connection.cancel()
                    }
                    return
                }
                result = .reachable(latencyMilliseconds: milliseconds(started.duration(to: clock.now)))
            case .waiting(let error):
                let failure = failure(for: error, localNetworkDenied: isLocalNetworkDenied(connection?.currentPath))
                // A transient path problem may clear before the deadline.
                guard failure != .otherError else { return }
                result = failure
            case .failed(let error):
                // During an exchange its own receive reports the failure.
                guard !handedOver.value else { return }
                result = failure(for: error, localNetworkDenied: isLocalNetworkDenied(connection?.currentPath))
            case .cancelled:
                result = .cancelled
            default:
                return
            }
            continuation.yield(result)
            continuation.finish()
            connection?.cancel()
        }
        connection.start(queue: queue)
        defer {
            connection.stateUpdateHandler = nil
            connection.cancel()
            continuation.finish()
        }

        let result = await withTaskGroup(of: ProbeResult.self) { group in
            group.addTask {
                var iterator = results.makeAsyncIterator()
                return await iterator.next() ?? .cancelled
            }
            group.addTask {
                do {
                    try await clock.sleep(until: started.advanced(by: timeout), tolerance: .zero)
                    return isLocalNetworkDenied(connection.currentPath) ? .localNetworkDenied : .timedOut
                } catch {
                    return .cancelled
                }
            }
            let first = await group.next() ?? .cancelled
            group.cancelAll()
            return first
        }
        return Task.isCancelled ? .cancelled : result
    }

    static func milliseconds(_ duration: Duration) -> Int {
        let parts = duration.components
        return Int(parts.seconds * 1_000 + parts.attoseconds / 1_000_000_000_000_000)
    }

    private static func isLocalNetworkDenied(_ path: NWPath?) -> Bool {
        path?.status == .unsatisfied && path?.unsatisfiedReason == .localNetworkDenied
    }

    static func failure(for error: NWError, localNetworkDenied: Bool) -> ProbeResult {
        if localNetworkDenied { return .localNetworkDenied }
        switch error {
        case .posix(.ECONNREFUSED): return .refused
        case .posix(.ETIMEDOUT), .dns(Int32(kDNSServiceErr_Timeout)): return .timedOut
        case .dns(Int32(kDNSServiceErr_NoSuchName)), .dns(Int32(kDNSServiceErr_NoSuchRecord)): return .hostNotFound
        default: return .otherError
        }
    }
}
