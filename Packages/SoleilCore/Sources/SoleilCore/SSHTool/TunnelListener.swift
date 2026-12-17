import Foundation
import Network
import Synchronization

/// Where a relayed connection goes.
public enum TunnelEndpoint: Sendable, Equatable {
    case tcp(host: String, port: Int)
    case unix(String)

    var nw: NWEndpoint {
        switch self {
        case .tcp(let host, let port): .hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: UInt16(port)) ?? .any)
        case .unix(let path): .unix(path: path)
        }
    }
}

/// How a proxy reaches what its clients ask for.
public enum ProxyDialer: Sendable, Equatable {
    /// Straight from this Mac (the reverse proxy). Loopback destinations are refused unless allowed (tests).
    case direct(allowsLoopback: Bool = false)
    /// Through a SOCKS5 server, ssh's internal `-D`.
    case socks(TunnelEndpoint)
}

public struct ProxyProtocols: OptionSet, Sendable {
    public let rawValue: Int
    public init(rawValue: Int) { self.rawValue = rawValue }
    public static let socks = ProxyProtocols(rawValue: 1)
    public static let http = ProxyProtocols(rawValue: 2)
}

public struct ProxyCredentials: Sendable, Equatable {
    public var username: String
    public var password: String
    public init(username: String, password: String) {
        self.username = username
        self.password = password
    }

    func matches(_ username: String, _ password: String) -> Bool {
        let user = Self.equal(Array(self.username.utf8), Array(username.utf8))
        let secret = Self.equal(Array(self.password.utf8), Array(password.utf8))
        return user && secret
    }

    /// Compares without stopping at the first difference.
    static func equal(_ a: [UInt8], _ b: [UInt8]) -> Bool {
        var difference = UInt8(truncatingIfNeeded: a.count ^ b.count)
        for index in 0..<max(a.count, b.count) {
            difference |= (index < a.count ? a[index] : 0) ^ (index < b.count ? b[index] : 0)
        }
        return difference == 0
    }
}

/// Live numbers of one listener.
public struct TunnelCounters: Sendable, Equatable {
    public var active = 0
    public var total = 0
    /// Toward the destination / back to the client.
    public var bytesOut: Int64 = 0
    public var bytesIn: Int64 = 0
    public init() {}
}

/// Soleil's own listener in front of an SSH forward: relays (`-L`, `-R`) or speaks SOCKS5 / HTTP
/// (proxies), and counts connections and bytes.
public final class TunnelListener: Sendable {
    public enum Service: Sendable {
        case pipe(TunnelEndpoint)
        case proxy(ProxyProtocols, dial: ProxyDialer, credentials: ProxyCredentials?, pac: String?)
    }

    public enum StartError: Error, LocalizedError, Equatable {
        case failed(String)
        public var errorDescription: String? {
            switch self { case .failed(let message): message }
        }
    }

    static let maximumConnections = 512
    static let handshakeTimeout: Duration = .seconds(20)

    let service: Service
    let bindHost: String
    let bindPort: Int
    private let queue = DispatchQueue(label: "io.github.leoing7.soleil.tunnel-listener")
    private let state = Mutex<(listener: NWListener?, connections: [ObjectIdentifier: RelayConnection], stopped: Bool)>(
        (nil, [:], false))
    private let counters = Mutex(TunnelCounters())

    public init(host: String, port: Int, service: Service) {
        bindHost = host
        bindPort = port
        self.service = service
    }

    public var snapshot: TunnelCounters { counters.withLock { $0 } }

    /// Starts listening; returns the actual port (useful with port 0).
    public func start() async throws(StartError) -> Int {
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        let host = bindHost == "*" || bindHost == "0.0.0.0" ? nil : bindHost
        let port = NWEndpoint.Port(rawValue: UInt16(bindPort)) ?? .any
        let listener: NWListener
        do {
            if let host {
                parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(host), port: port)
                listener = try NWListener(using: parameters)
            } else {
                listener = try NWListener(using: parameters, on: port)
            }
        } catch {
            throw .failed("无法监听 \(bindHost):\(bindPort)：\(error.localizedDescription)")
        }
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        let result: Result<Int, StartError> = await withCheckedContinuation { continuation in
            let once = Once()
            @Sendable func finish(_ value: Result<Int, StartError>) {
                if once.claim() { continuation.resume(returning: value) }
            }
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready: finish(.success(Int(listener.port?.rawValue ?? 0)))
                case .failed(let error):
                    finish(.failure(.failed(Self.describe(error, host: self.bindHost, port: self.bindPort))))
                case .cancelled: finish(.failure(.failed("监听已取消")))
                default: break
                }
            }
            listener.start(queue: queue)
        }
        switch result {
        case .success(let actual):
            let stopped = state.withLock { state -> Bool in
                if state.stopped { return true }
                state.listener = listener
                return false
            }
            if stopped { listener.cancel(); throw .failed("监听已取消") }
            return actual
        case .failure(let error):
            listener.cancel()
            throw error
        }
    }

    public func stop() {
        let (listener, connections) = state.withLock { state in
            state.stopped = true
            defer { state.listener = nil; state.connections = [:] }
            return (state.listener, Array(state.connections.values))
        }
        listener?.cancel()
        for connection in connections { connection.close() }
    }

    static func describe(_ error: NWError, host: String, port: Int) -> String {
        if case .posix(let code) = error, code == .EADDRINUSE { return "端口 \(port) 已被占用" }
        if case .posix(let code) = error, code == .EACCES { return "没有权限监听端口 \(port)" }
        return "无法监听 \(host):\(port)：\(error.localizedDescription)"
    }

    private func accept(_ connection: NWConnection) {
        let relay = RelayConnection(client: connection, queue: queue)
        let key = ObjectIdentifier(relay)
        let admitted = state.withLock { state -> Bool in
            guard !state.stopped, state.connections.count < Self.maximumConnections else { return false }
            state.connections[key] = relay
            return true
        }
        guard admitted else { connection.cancel(); return }
        counters.withLock { $0.active += 1; $0.total += 1 }
        let service = self.service
        Task {
            await relay.run(service: service) { outbound, inbound in
                self.counters.withLock { $0.bytesOut += outbound; $0.bytesIn += inbound }
            }
            self.state.withLock { _ = $0.connections.removeValue(forKey: key) }
            self.counters.withLock { $0.active -= 1 }
        }
    }
}

// MARK: - One client

/// True for the first caller only.
final class Once: Sendable {
    private let flag = Mutex(false)
    func claim() -> Bool { flag.withLock { let was = $0; $0 = true; return !was } }
}

/// An NWConnection read as a byte stream.
final class ByteStream: @unchecked Sendable {
    let connection: NWConnection
    private let queue: DispatchQueue
    /// Bytes read but not consumed. Touched by one task at a time (the handshake, then one pump).
    var buffer = Data()

    init(_ connection: NWConnection, queue: DispatchQueue) {
        self.connection = connection
        self.queue = queue
    }

    func open() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            let once = Once()
            @Sendable func finish(_ error: (any Error)?) {
                guard once.claim() else { return }
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready: finish(nil)
                case .failed(let error), .waiting(let error): finish(error)
                case .cancelled: finish(CancellationError())
                default: break
                }
            }
            connection.start(queue: queue)
        }
    }

    /// The next bytes, or nil at end of stream.
    func receive() async throws -> Data? {
        if !buffer.isEmpty {
            defer { buffer = Data() }
            return buffer
        }
        return try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
                if let data, !data.isEmpty { continuation.resume(returning: data) }
                else if let error { continuation.resume(throwing: error) }
                else if isComplete { continuation.resume(returning: nil) }
                else { continuation.resume(returning: Data()) }
            }
        }
    }

    func read(exactly count: Int) async throws -> Data {
        while buffer.count < count {
            guard let more = try await receiveMore() else { throw ProxyError.closed }
            buffer.append(more)
        }
        let result = buffer.prefix(count)
        buffer = Data(buffer.dropFirst(count))
        return Data(result)
    }

    /// Up to and including `delimiter`.
    func read(until delimiter: Data, limit: Int) async throws -> Data {
        while true {
            if let range = buffer.range(of: delimiter) {
                let result = buffer[..<range.upperBound]
                buffer = Data(buffer[range.upperBound...])
                return Data(result)
            }
            guard buffer.count < limit else { throw ProxyError.tooLarge }
            guard let more = try await receiveMore() else { throw ProxyError.closed }
            buffer.append(more)
        }
    }

    private func receiveMore() async throws -> Data? {
        try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
                if let data, !data.isEmpty { continuation.resume(returning: data) }
                else if let error { continuation.resume(throwing: error) }
                else if isComplete { continuation.resume(returning: nil) }
                else { continuation.resume(returning: Data()) }
            }
        }
    }

    func send(_ data: Data) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
    }

    /// Half-close: no more bytes from us.
    func finishSending() {
        connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent)
    }

    func close() { connection.cancel() }
}

enum ProxyError: Error {
    case closed, tooLarge, refused, malformed
}

final class RelayConnection: @unchecked Sendable {
    let client: ByteStream
    private let queue: DispatchQueue
    private let upstream = Mutex<ByteStream?>(nil)

    init(client: NWConnection, queue: DispatchQueue) {
        self.client = ByteStream(client, queue: queue)
        self.queue = queue
    }

    func close() {
        client.close()
        upstream.withLock { $0 }?.close()
    }

    typealias Count = @Sendable (Int64, Int64) -> Void

    func run(service: TunnelListener.Service, count: @escaping Count) async {
        do {
            try await client.open()
            let target: ByteStream
            switch service {
            case .pipe(let endpoint):
                target = try await dial(endpoint)
            case .proxy(let protocols, let dialer, let credentials, let pac):
                guard let opened = try await withTimeout(TunnelListener.handshakeTimeout, onTimeout: { self.close() }, {
                    try await ProxyHandshake(client: self.client, protocols: protocols, credentials: credentials,
                                             pac: pac, dial: { host, port in try await self.dial(host: host, port: port, via: dialer) })
                        .run()
                }) else { close(); return }
                target = opened
            }
            await pump(target, count: count)
        } catch {
            close()
        }
    }

    private func dial(_ endpoint: TunnelEndpoint) async throws -> ByteStream {
        let stream = ByteStream(NWConnection(to: endpoint.nw, using: .tcp), queue: queue)
        upstream.withLock { $0 = stream }
        try await withTimeout(.seconds(15), onTimeout: { stream.close() }) { try await stream.open() }
        return stream
    }

    private func dial(host: String, port: Int, via dialer: ProxyDialer) async throws -> ByteStream {
        switch dialer {
        case .direct(let allowsLoopback):
            if !allowsLoopback, ProxyHandshake.isLoopbackName(host) { throw ProxyError.refused }
            let stream = try await dial(.tcp(host: host, port: port))
            if !allowsLoopback, case .hostPort(let address, _)? = stream.connection.currentPath?.remoteEndpoint,
               ProxyHandshake.isLoopback(address) {
                stream.close()
                throw ProxyError.refused
            }
            return stream
        case .socks(let endpoint):
            let stream = try await dial(endpoint)
            try await SOCKS5Client.connect(stream, host: host, port: port)
            return stream
        }
    }

    /// Both directions until both ends are done.
    private func pump(_ target: ByteStream, count: @escaping Count) async {
        let client = self.client
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                do {
                    while let data = try await client.receive() {
                        if data.isEmpty { continue }
                        try await target.send(data)
                        count(Int64(data.count), 0)
                    }
                    target.finishSending()
                } catch {
                    client.close(); target.close()
                }
            }
            group.addTask {
                do {
                    while let data = try await target.receive() {
                        if data.isEmpty { continue }
                        try await client.send(data)
                        count(0, Int64(data.count))
                    }
                    client.finishSending()
                } catch {
                    client.close(); target.close()
                }
            }
        }
        client.close()
        target.close()
    }
}

/// Runs `operation`; after `duration` calls `onTimeout` (which must make it return, e.g. by
/// closing its connection, since a blocked network read ignores cancellation) and throws.
func withTimeout<T: Sendable>(_ duration: Duration, onTimeout: @escaping @Sendable () -> Void,
                              _ operation: @escaping @Sendable () async throws -> T) async throws -> T {
    let timedOut = Once()
    let timer = Task {
        try await Task.sleep(for: duration)
        if timedOut.claim() { onTimeout() }
    }
    defer { timer.cancel() }
    let value = try await operation()
    if !timedOut.claim() { throw ProxyError.closed }
    return value
}

// MARK: - SOCKS5 / HTTP server side

struct ProxyHandshake {
    let client: ByteStream
    let protocols: ProxyProtocols
    let credentials: ProxyCredentials?
    let pac: String?
    let dial: (String, Int) async throws -> ByteStream

    /// The connected destination, or nil when the request was answered here (PAC, refusal).
    func run() async throws -> ByteStream? {
        let first = try await client.read(exactly: 1)
        client.buffer = first + client.buffer
        if first.first == 0x05, protocols.contains(.socks) { return try await socks() }
        if protocols.contains(.http), let byte = first.first, (0x41...0x5A).contains(byte) { return try await http() }
        return nil
    }

    // RFC 1928 / 1929
    private func socks() async throws -> ByteStream? {
        let head = try await client.read(exactly: 2)
        let methods = try await client.read(exactly: Int(head[head.startIndex + 1]))
        if let credentials {
            guard methods.contains(0x02) else { try await client.send(Data([0x05, 0xFF])); return nil }
            try await client.send(Data([0x05, 0x02]))
            let version = try await client.read(exactly: 2)
            let user = try await client.read(exactly: Int(version[version.startIndex + 1]))
            let passwordLength = try await client.read(exactly: 1)
            let password = try await client.read(exactly: Int(passwordLength[passwordLength.startIndex]))
            let ok = credentials.matches(String(decoding: user, as: UTF8.self), String(decoding: password, as: UTF8.self))
            try await client.send(Data([0x01, ok ? 0x00 : 0x01]))
            guard ok else { return nil }
        } else {
            guard methods.contains(0x00) else { try await client.send(Data([0x05, 0xFF])); return nil }
            try await client.send(Data([0x05, 0x00]))
        }
        let request = try await client.read(exactly: 4)
        let command = request[request.startIndex + 1], type = request[request.startIndex + 3]
        let host: String
        switch type {
        case 0x01:
            host = try await client.read(exactly: 4).map(String.init).joined(separator: ".")
        case 0x03:
            let length = try await client.read(exactly: 1)
            host = String(decoding: try await client.read(exactly: Int(length[length.startIndex])), as: UTF8.self)
        case 0x04:
            let bytes = try await client.read(exactly: 16)
            host = stride(from: 0, to: 16, by: 2).map { String(format: "%x", Int(bytes[bytes.startIndex + $0]) << 8 | Int(bytes[bytes.startIndex + $0 + 1])) }
                .joined(separator: ":")
        default:
            try await client.send(Self.socksReply(0x08)); return nil
        }
        let portBytes = try await client.read(exactly: 2)
        let port = Int(portBytes[portBytes.startIndex]) << 8 | Int(portBytes[portBytes.startIndex + 1])
        guard command == 0x01 else { try await client.send(Self.socksReply(0x07)); return nil }
        do {
            let target = try await dial(host, port)
            try await client.send(Self.socksReply(0x00))
            return target
        } catch {
            try? await client.send(Self.socksReply(0x05))
            return nil
        }
    }

    static func socksReply(_ code: UInt8) -> Data { Data([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]) }

    private func http() async throws -> ByteStream? {
        let head = try await client.read(until: Data("\r\n\r\n".utf8), limit: 64 * 1024)
        guard let request = HTTPProxyRequest(String(decoding: head, as: UTF8.self)) else {
            try await respond(400, "Bad Request"); return nil
        }
        if request.isPACRequest {
            guard let pac else { try await respond(404, "Not Found"); return nil }
            let body = Data(pac.utf8)
            try await client.send(Data(("HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\n"
                + "Content-Length: \(body.count)\r\nConnection: close\r\n\r\n").utf8) + body)
            return nil
        }
        if let credentials {
            guard let given = request.basicCredentials, credentials.matches(given.0, given.1) else {
                try await client.send(Data(("HTTP/1.1 407 Proxy Authentication Required\r\n"
                    + "Proxy-Authenticate: Basic realm=\"Soleil\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").utf8))
                return nil
            }
        }
        guard let target = request.target else { try await respond(400, "Bad Request"); return nil }
        let upstream: ByteStream
        do {
            upstream = try await dial(target.host, target.port)
        } catch {
            try await respond(502, "Bad Gateway"); return nil
        }
        if request.isConnect {
            try await client.send(Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8))
        } else {
            try await upstream.send(Data(request.forwardedHead.utf8))
        }
        return upstream
    }

    private func respond(_ status: Int, _ reason: String) async throws {
        try await client.send(Data("HTTP/1.1 \(status) \(reason)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8))
    }

    static func isLoopbackName(_ host: String) -> Bool {
        let lower = host.lowercased()
        if lower == "localhost" || lower.hasSuffix(".localhost") || lower == "0.0.0.0" || lower == "::" { return true }
        var v4 = in_addr()
        if inet_pton(AF_INET, lower, &v4) == 1 { return UInt32(bigEndian: v4.s_addr) >> 24 == 127 }
        return lower == "::1" || lower == "[::1]"
    }

    static func isLoopback(_ host: NWEndpoint.Host) -> Bool {
        switch host {
        case .ipv4(let address): address.isLoopback || address == .any
        case .ipv6(let address): address.isLoopback || address == .any
        case .name(let name, _): isLoopbackName(name)
        @unknown default: true
        }
    }
}

/// One HTTP proxy request head.
struct HTTPProxyRequest {
    let method: String
    let uri: String
    let version: String
    let headers: [(String, String)]

    init?(_ text: String) {
        var lines = text.components(separatedBy: "\r\n")
        let parts = lines.removeFirst().split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count == 3, parts[2].hasPrefix("HTTP/1.") else { return nil }
        method = String(parts[0])
        uri = String(parts[1])
        version = String(parts[2])
        headers = lines.compactMap { line in
            guard let colon = line.firstIndex(of: ":") else { return nil }
            return (String(line[..<colon]), line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces))
        }
    }

    var isConnect: Bool { method == "CONNECT" }
    var isPACRequest: Bool { method == "GET" && (uri == "/proxy.pac" || uri == "/pac") }

    var basicCredentials: (String, String)? {
        guard let value = headers.first(where: { $0.0.caseInsensitiveCompare("Proxy-Authorization") == .orderedSame })?.1,
              value.lowercased().hasPrefix("basic "),
              let data = Data(base64Encoded: String(value.dropFirst(6)).trimmingCharacters(in: .whitespaces)),
              let text = String(data: data, encoding: .utf8), let colon = text.firstIndex(of: ":") else { return nil }
        return (String(text[..<colon]), String(text[text.index(after: colon)...]))
    }

    /// CONNECT's authority, or the host of an absolute `http://` URI.
    var target: (host: String, port: Int)? {
        if isConnect { return Self.authority(uri, defaultPort: 443) }
        guard uri.lowercased().hasPrefix("http://") else { return nil }
        let rest = uri.dropFirst(7)
        let authority = rest.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
        guard !authority.contains("@") else { return nil }
        return Self.authority(String(authority), defaultPort: 80)
    }

    /// The request as the origin server should get it: origin-form, no proxy headers, one request.
    var forwardedHead: String {
        let rest = uri.dropFirst(7).drop { $0 != "/" && $0 != "?" }
        let path = rest.isEmpty ? "/" : (rest.hasPrefix("?") ? "/" + rest : String(rest))
        var lines = ["\(method) \(path) \(version)"]
        for (name, value) in headers {
            let lower = name.lowercased()
            if lower.hasPrefix("proxy-") || lower == "connection" || lower == "keep-alive" { continue }
            lines.append("\(name): \(value)")
        }
        lines.append("Connection: close")
        return lines.joined(separator: "\r\n") + "\r\n\r\n"
    }

    static func authority(_ text: String, defaultPort: Int) -> (host: String, port: Int)? {
        var host = text, port = defaultPort
        if text.hasPrefix("[") {
            guard let close = text.firstIndex(of: "]") else { return nil }
            host = String(text[text.index(after: text.startIndex)..<close])
            let after = text[text.index(after: close)...]
            if after.hasPrefix(":") { guard let p = Int(after.dropFirst()) else { return nil }; port = p }
        } else if let colon = text.lastIndex(of: ":") {
            host = String(text[..<colon])
            guard let p = Int(text[text.index(after: colon)...]) else { return nil }
            port = p
        }
        guard !host.isEmpty, (1...65535).contains(port), host.utf8.count <= 255 else { return nil }
        return (host, port)
    }
}

/// The client side of SOCKS5 CONNECT, toward ssh's `-D`.
enum SOCKS5Client {
    static func connect(_ stream: ByteStream, host: String, port: Int) async throws {
        let name = Array(host.utf8)
        guard name.count <= 255 else { throw ProxyError.malformed }
        try await stream.send(Data([0x05, 0x01, 0x00]))
        let method = try await stream.read(exactly: 2)
        guard method == Data([0x05, 0x00]) else { throw ProxyError.refused }
        try await stream.send(Data([0x05, 0x01, 0x00, 0x03, UInt8(name.count)] + name + [UInt8(port >> 8), UInt8(port & 0xFF)]))
        let reply = try await stream.read(exactly: 4)
        guard reply[reply.startIndex + 1] == 0x00 else { throw ProxyError.refused }
        switch reply[reply.startIndex + 3] {
        case 0x01: _ = try await stream.read(exactly: 4 + 2)
        case 0x04: _ = try await stream.read(exactly: 16 + 2)
        case 0x03:
            let length = try await stream.read(exactly: 1)
            _ = try await stream.read(exactly: Int(length[length.startIndex]) + 2)
        default: throw ProxyError.malformed
        }
    }
}
