import Foundation
import Network

public struct DirectAddressSelection: Equatable, Sendable {
    public let hostName: String
    public let numericAddress: String
    public let port: Int

    init?(hostName: String, numericAddress: String, port: Int) {
        guard let host = DiagnosticEndpoint.normalizedHost(hostName), !DiagnosticEndpoint.isIP(host),
              let address = DiagnosticEndpoint.normalizedHost(numericAddress), DiagnosticEndpoint.isIP(address),
              (1...65535).contains(port) else { return nil }
        self.hostName = host
        self.numericAddress = address
        self.port = port
    }

    public static func eligible(for profile: ConnectionProfile) -> Bool {
        guard !profile.tunnel.enabled, profile.extraArguments.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let host = DiagnosticEndpoint.normalizedHost(profile.host) else { return false }
        return !DiagnosticEndpoint.isIP(host) && (1...65535).contains(profile.port)
    }

    func matches(_ profile: ConnectionProfile) -> Bool {
        Self.eligible(for: profile) && port == profile.port
            && hostName == DiagnosticEndpoint.normalizedHost(profile.host)
    }

    /// Asks Network.framework to pick among multiple DNS answers. This connection only handshakes.
    public static func select(for profile: ConnectionProfile) async -> Self? {
        guard eligible(for: profile), !Task.isCancelled,
              let host = DiagnosticEndpoint.normalizedHost(profile.host),
              let port = NWEndpoint.Port(rawValue: UInt16(profile.port)) else { return nil }
        let clock = ContinuousClock()
        let deadline = clock.now + .milliseconds(800)
        let addresses = await ConnectionDiagnostics.addresses(host, timeout: .milliseconds(250))
        guard addresses.count > 1, !Task.isCancelled, clock.now < deadline else { return nil }

        let parameters = NWParameters.tcp
        parameters.preferNoProxies = true
        let connection = NWConnection(host: NWEndpoint.Host(host), port: port, using: parameters)
        let queue = DispatchQueue(label: "io.github.leoing7.soleil.direct-address", qos: .utility)
        let (values, output) = AsyncStream<Self>.makeStream(bufferingPolicy: .bufferingOldest(1))
        connection.stateUpdateHandler = { [weak connection] state in
            switch state {
            case .ready:
                guard let connection else {
                    output.finish()
                    return
                }
                connection.requestEstablishmentReport(queue: queue) { report in
                    if report?.usedProxy != true {
                        let endpoints = [report?.resolutions.last?.successfulEndpoint, connection.currentPath?.remoteEndpoint]
                        for endpoint in endpoints {
                            if case .hostPort(let numeric, let connectedPort) = endpoint, connectedPort == port,
                               let chosen = Self(hostName: host, numericAddress: String(describing: numeric), port: profile.port),
                               addresses.contains(chosen.numericAddress) {
                                output.yield(chosen)
                                break
                            }
                        }
                    }
                    output.finish()
                    connection.cancel()
                }
            case .failed, .cancelled:
                output.finish()
            default:
                break
            }
        }
        connection.start(queue: queue)
        defer {
            connection.stateUpdateHandler = nil
            output.finish()
            connection.cancel()
        }
        let selection = await withTaskGroup(of: Self?.self) { group in
            group.addTask {
                var iterator = values.makeAsyncIterator()
                return await iterator.next()
            }
            group.addTask {
                try? await clock.sleep(until: deadline, tolerance: .zero)
                return nil
            }
            let selected = await group.next() ?? nil
            group.cancelAll()
            return selected
        }
        return Task.isCancelled ? nil : selection
    }
}
