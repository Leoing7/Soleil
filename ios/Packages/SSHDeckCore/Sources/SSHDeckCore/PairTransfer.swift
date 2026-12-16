import Foundation
import Network

public struct PairSummary: Codable, Sendable {
    public let hosts: Int
    public let tunnels: Int
    public let knownHosts: Int
    public let notebook: Int
    public let devices: Int
    public let hasCredentials: Bool
    public let hasPrivateKeys: Bool
}

public struct PairTransfer: Sendable, CustomReflectable {
    let payload: PairPayload
    private let expires: ContinuousClock.Instant

    private init(_ payload: PairPayload) {
        self.payload = payload
        self.expires = .now.advanced(by: .seconds(90))
    }

    public var summary: PairSummary {
        let keys = Array(payload.secrets?.keys ?? [:].keys)
        return PairSummary(hosts: payload.hosts?.count ?? 0, tunnels: payload.tunnels?.count ?? 0,
                           knownHosts: payload.knownHosts?.count ?? 0, notebook: payload.notebook?.count ?? 0,
                           devices: payload.devices?.count ?? 0, hasCredentials: keys.contains { !$0.hasSuffix(":privateKey") },
                           hasPrivateKeys: keys.contains { $0.hasSuffix(":privateKey") })
    }

    public var customMirror: Mirror { Mirror(self, children: [(label: String?, value: Any)]()) }

    public static func receive(_ uri: String, allowLoopback: Bool = false) async throws -> PairTransfer {
        let link = try PairLink(uri, allowLoopback: allowLoopback)
        let request = try PairHTTPRequest(link: link)
        let response = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { request.start($0) }
        } onCancel: {
            request.cancel()
        }
        try Task.checkCancellation()
        return try PairTransfer(PairPayload.decode(response, link: link))
    }

    func checkExpiry() throws {
        if ContinuousClock.now >= expires { throw ConfigError.pairExpired }
    }
}

// Queue-confined HTTP/1.1 client for the desktop's numeric-address, fixed-length response.
// A direct Network.framework socket cannot follow redirects or use a system HTTP proxy.
private final class PairHTTPRequest: @unchecked Sendable {
    private static let maxHeader = 8192
    private let queue = DispatchQueue(label: "dev.sshdeck.pair-http")
    private let connection: NWConnection
    private let request: Data
    private var response = Data()
    private var bodyLength: Int?
    private var continuation: CheckedContinuation<Data, any Error>?
    private var deadline: DispatchWorkItem?
    private var finished = false

    init(link: PairLink) throws {
        guard let address = IPv4Address(link.host), let port = NWEndpoint.Port(rawValue: link.port) else {
            throw PairingError.invalidLink
        }
        connection = NWConnection(host: .ipv4(address), port: port, using: .tcp)
        request = Data(("GET /\(link.claim) HTTP/1.1\r\nHost: \(link.host):\(link.port)\r\n"
                        + "Accept: application/json\r\nConnection: close\r\n\r\n").utf8)
    }

    func start(_ callback: CheckedContinuation<Data, any Error>) {
        queue.async { [self] in
            guard !finished else { callback.resume(throwing: CancellationError()); return }
            continuation = callback
            let timer = DispatchWorkItem { [weak self] in self?.finish(.failure(PairingError.timedOut)) }
            deadline = timer
            queue.asyncAfter(deadline: .now() + 10, execute: timer)
            connection.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    self?.send()
                case .failed, .cancelled:
                    self?.finish(.failure(PairingError.requestFailed))
                default:
                    break
                }
            }
            connection.start(queue: queue)
        }
    }

    func cancel() {
        queue.async { [self] in finish(.failure(CancellationError())) }
    }

    private func send() {
        connection.send(content: request, completion: .contentProcessed { [weak self] error in
            if error != nil { self?.finish(.failure(PairingError.requestFailed)) }
            else { self?.read() }
        })
    }

    private func read() {
        guard !finished else { return }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 32 * 1024) { [weak self] data, _, done, error in
            guard let self, !finished else { return }
            if error != nil { finish(.failure(PairingError.requestFailed)); return }
            if let data { response.append(data) }
            do {
                if bodyLength == nil { try readHeader() }
                if let bodyLength, response.count >= bodyLength {
                    guard response.count == bodyLength else { throw PairingError.invalidEnvelope }
                    finish(.success(response))
                } else if done {
                    throw PairingError.requestFailed
                } else {
                    read()
                }
            } catch {
                finish(.failure(error))
            }
        }
    }

    private func readHeader() throws {
        guard let separator = response.range(of: Data([13, 10, 13, 10])) else {
            if response.count > Self.maxHeader { throw PairingError.invalidEnvelope }
            return
        }
        guard separator.lowerBound - response.startIndex <= Self.maxHeader,
              let header = String(data: response[..<separator.lowerBound], encoding: .ascii)
        else { throw PairingError.invalidEnvelope }
        let lines = header.components(separatedBy: "\r\n")
        let statusLine = lines.first?.split(separator: " ", maxSplits: 2) ?? []
        guard statusLine.count >= 2, ["HTTP/1.0", "HTTP/1.1"].contains(statusLine[0]),
              let status = Int(statusLine[1]) else { throw PairingError.invalidEnvelope }
        if (300...399).contains(status) { throw PairingError.redirect }
        guard status == 200 else { throw PairingError.requestFailed }
        var length: Int?
        for line in lines.dropFirst() {
            let fields = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
            guard fields.count == 2, !fields[0].isEmpty else { throw PairingError.invalidEnvelope }
            switch fields[0].lowercased() {
            case "content-length":
                let value = fields[1].trimmingCharacters(in: .whitespaces)
                guard length == nil, value.wholeMatch(of: /[0-9]+/) != nil, let count = Int(value), count > 0
                else { throw PairingError.invalidEnvelope }
                if count > PairEnvelope.maxBytes { throw PairingError.responseTooLarge }
                length = count
            case "transfer-encoding", "content-encoding":
                throw PairingError.invalidEnvelope
            default:
                break
            }
        }
        guard let length else { throw PairingError.invalidEnvelope }
        bodyLength = length
        response.removeSubrange(..<separator.upperBound)
    }

    private func finish(_ result: Result<Data, any Error>) {
        guard !finished else { return }
        finished = true
        deadline?.cancel()
        deadline = nil
        connection.stateUpdateHandler = nil
        connection.cancel()
        let callback = continuation
        continuation = nil
        response = Data()
        callback?.resume(with: result)
    }
}
