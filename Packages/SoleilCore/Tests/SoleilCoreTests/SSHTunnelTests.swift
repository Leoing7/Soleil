import Foundation
import Network
import Synchronization
import Testing
@testable import SoleilCore

/// Answers every connection with an HTTP response whose body is the request line it got.
final class LineEchoServer: Sendable {
    let listener: NWListener
    let queue = DispatchQueue(label: "test.echo")

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async -> Int {
        listener.newConnectionHandler = { [queue] connection in
            connection.start(queue: queue)
            LineEchoServer.serve(connection, buffer: Data())
        }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let once = Once()
            listener.stateUpdateHandler = { if case .ready = $0, once.claim() { continuation.resume() } }
            listener.start(queue: queue)
        }
        return Int(listener.port!.rawValue)
    }

    static func serve(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, done, error in
            var buffer = buffer
            if let data { buffer.append(data) }
            if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                let line = String(decoding: buffer[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")[0]
                let body = Data(line.utf8)
                connection.send(content: Data("HTTP/1.0 200 OK\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body,
                                completion: .contentProcessed { _ in connection.cancel() })
            } else if !done, error == nil {
                serve(connection, buffer: buffer)
            } else {
                connection.cancel()
            }
        }
    }

    func stop() { listener.cancel() }
}

func curl(_ arguments: [String]) throws -> (status: Int32, output: String) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
    process.arguments = ["-s", "-m", "10", "--noproxy", ""] + arguments
    process.environment = [:]
    let output = Pipe()
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, String(decoding: data, as: UTF8.self))
}

@Suite(.serialized) struct SSHTunnelListenerTests {
    func withServer(_ body: (Int) async throws -> Void) async throws {
        let server = try LineEchoServer()
        let port = await server.start()
        defer { server.stop() }
        try await body(port)
    }

    @Test func pipeRelaysAndCounts() async throws {
        try await withServer { server in
            let listener = TunnelListener(host: "127.0.0.1", port: 0, service: .pipe(.tcp(host: "127.0.0.1", port: server)))
            let port = try await listener.start()
            defer { listener.stop() }
            let result = try curl(["http://127.0.0.1:\(port)/hello"])
            #expect(result.output == "GET /hello HTTP/1.1")
            try await Task.sleep(for: .milliseconds(100))
            let counters = listener.snapshot
            #expect(counters.total == 1 && counters.active == 0)
            #expect(counters.bytesOut > 0 && counters.bytesIn > 0)
        }
    }

    @Test func httpProxyForwardsOriginFormAndConnect() async throws {
        try await withServer { server in
            let listener = TunnelListener(host: "127.0.0.1", port: 0,
                                          service: .proxy(.http, dial: .direct(allowsLoopback: true), credentials: nil, pac: nil))
            let port = try await listener.start()
            defer { listener.stop() }
            #expect(try curl(["-x", "http://127.0.0.1:\(port)", "http://127.0.0.1:\(server)/a?b=1"]).output
                    == "GET /a?b=1 HTTP/1.1")
            #expect(try curl(["-p", "-x", "http://127.0.0.1:\(port)", "http://127.0.0.1:\(server)/tunnel"]).output
                    == "GET /tunnel HTTP/1.1")
        }
    }

    @Test func credentialsAreRequired() async throws {
        try await withServer { server in
            let credentials = ProxyCredentials(username: "soleil", password: "s3cret")
            let listener = TunnelListener(host: "127.0.0.1", port: 0,
                                          service: .proxy([.http, .socks], dial: .direct(allowsLoopback: true),
                                                          credentials: credentials, pac: nil))
            let port = try await listener.start()
            defer { listener.stop() }
            let url = "http://127.0.0.1:\(server)/x"
            #expect(try curl(["--socks5-hostname", "soleil:s3cret@127.0.0.1:\(port)", url]).output == "GET /x HTTP/1.1")
            #expect(try curl(["--socks5-hostname", "soleil:wrong@127.0.0.1:\(port)", url]).output.isEmpty)
            #expect(try curl(["--socks5-hostname", "127.0.0.1:\(port)", url]).output.isEmpty)
            #expect(try curl(["-x", "http://soleil:s3cret@127.0.0.1:\(port)", url]).output == "GET /x HTTP/1.1")
            #expect(try curl(["-o", "/dev/null", "-w", "%{http_code}", "-x", "http://127.0.0.1:\(port)", url]).output == "407")
        }
    }

    @Test func mixedProxyChainsThroughSocksAndServesPAC() async throws {
        try await withServer { server in
            let socks = TunnelListener(host: "127.0.0.1", port: 0,
                                       service: .proxy(.socks, dial: .direct(allowsLoopback: true), credentials: nil, pac: nil))
            let socksPort = try await socks.start()
            defer { socks.stop() }
            let mixed = TunnelListener(host: "127.0.0.1", port: 0,
                                       service: .proxy([.http, .socks], dial: .socks(.tcp(host: "127.0.0.1", port: socksPort)),
                                                       credentials: nil, pac: "function FindProxyForURL(){}"))
            let port = try await mixed.start()
            defer { mixed.stop() }
            let url = "http://127.0.0.1:\(server)/chain"
            #expect(try curl(["-x", "http://127.0.0.1:\(port)", url]).output == "GET /chain HTTP/1.1")
            #expect(try curl(["--socks5-hostname", "127.0.0.1:\(port)", url]).output == "GET /chain HTTP/1.1")
            #expect(try curl(["http://127.0.0.1:\(port)/proxy.pac"]).output == "function FindProxyForURL(){}")
            #expect(socks.snapshot.total == 2)
        }
    }

    @Test func reverseProxyRefusesLoopback() async throws {
        try await withServer { server in
            let listener = TunnelListener(host: "127.0.0.1", port: 0,
                                          service: .proxy([.http, .socks], dial: .direct(), credentials: nil, pac: nil))
            let port = try await listener.start()
            defer { listener.stop() }
            for host in ["127.0.0.1", "localhost", "[::1]"] {
                let url = "http://\(host):\(server)/x"
                #expect(try curl(["-o", "/dev/null", "-w", "%{http_code}", "-x", "http://127.0.0.1:\(port)", url]).output == "502")
                #expect(try curl(["--socks5-hostname", "127.0.0.1:\(port)", url]).output.isEmpty)
            }
        }
    }

    @Test func portInUseIsReported() async throws {
        let first = TunnelListener(host: "127.0.0.1", port: 0, service: .pipe(.tcp(host: "127.0.0.1", port: 9)))
        let port = try await first.start()
        defer { first.stop() }
        let second = TunnelListener(host: "127.0.0.1", port: port, service: .pipe(.tcp(host: "127.0.0.1", port: 9)))
        await #expect(throws: TunnelListener.StartError.self) { _ = try await second.start() }
    }
}

@Suite struct SSHTunnelModelTests {
    @Test func forwardSpecs() {
        var tunnel = SSHTunnelDefinition(host: "arch", kind: .local, listenPort: 8080, targetHost: "db", targetPort: 5432)
        #expect(tunnel.forwardSpec(socketPath: "/p/s", localPort: 0) == ["-L", "/p/s:db:5432"])
        tunnel.targetHost = "fe80::1"
        #expect(tunnel.forwardSpec(socketPath: "/p/s", localPort: 0) == ["-L", "/p/s:[fe80::1]:5432"])
        tunnel.kind = .remote
        tunnel.bindAddress = "0.0.0.0"
        #expect(tunnel.forwardSpec(socketPath: "", localPort: 40001) == ["-R", "*:8080:127.0.0.1:40001"])
        tunnel.kind = .mixed
        #expect(tunnel.forwardSpec(socketPath: "", localPort: 40002) == ["-D", "127.0.0.1:40002"])
        #expect(SSHTunnelDefinition.muxArguments(controlPath: "/c", host: "arch", cancel: true, specs: ["-D", "x"])
                == ["-F", "/dev/null", "-o", "BatchMode=yes", "-S", "/c", "-O", "cancel", "-D", "x", "--", "arch"])
    }

    @Test func validation() {
        var tunnel = SSHTunnelDefinition(host: "arch", kind: .local, listenPort: 8080, targetHost: "db", targetPort: 5432)
        #expect(tunnel.validationIssues().isEmpty)
        tunnel.targetHost = "db -oProxyCommand=x"
        tunnel.bindAddress = "lan"
        tunnel.listenPort = 70000
        #expect(tunnel.validationIssues().count == 3)
        tunnel = SSHTunnelDefinition(host: "-x", kind: .socks, listenPort: 1080)
        #expect(tunnel.validationIssues() == ["请选择一台 SSH 主机"])
        tunnel = SSHTunnelDefinition(host: "arch", kind: .reverseProxy, listenPort: 3128, username: "a b")
        #expect(tunnel.validationIssues().count == 1)
    }

    @Test func pacAndTraffic() {
        let tunnel = SSHTunnelDefinition(host: "arch", kind: .mixed, bindAddress: "0.0.0.0", listenPort: 7890)
        #expect(tunnel.pacScript(port: 7890).contains("PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:7890"))
        var traffic = SSHTunnelTraffic()
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        traffic.add(100, to: tunnel.id, at: now)
        traffic.add(50, to: tunnel.id, at: now.addingTimeInterval(-3600 * 30))
        traffic.add(7, to: tunnel.id, at: now.addingTimeInterval(-3600 * 24 * 40))
        #expect(traffic.total(tunnel.id, lastHours: 24, now: now) == 100)
        #expect(traffic.total(tunnel.id, lastHours: 24 * 7, now: now) == 150)
        traffic.prune(now: now, keeping: [tunnel.id])
        #expect(traffic.total(tunnel.id, lastHours: 24 * 60, now: now) == 150)
        let decoded = try? JSONDecoder().decode(SSHTunnelTraffic.self, from: JSONEncoder().encode(traffic))
        #expect(decoded == traffic)
        #expect(SSHTunnelBackoff.delay(attempt: 0) == 1 && SSHTunnelBackoff.delay(attempt: 99) == 60)
        #expect(ProxyPassword.generate().count == 20)
    }

    @Test func httpRequestParsing() throws {
        let request = try #require(HTTPProxyRequest(
            "GET http://example.com:8080/a?b HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic c29sZWlsOng6eQ==\r\nConnection: keep-alive\r\n\r\n"))
        #expect(request.target! == ("example.com", 8080))
        #expect(request.basicCredentials! == ("soleil", "x:y"))
        #expect(request.forwardedHead == "GET /a?b HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n")
        #expect(HTTPProxyRequest("CONNECT [::1]:443 HTTP/1.1\r\n\r\n")!.target! == ("::1", 443))
        #expect(HTTPProxyRequest("GET http://u@evil/ HTTP/1.1\r\n\r\n")!.target == nil)
        #expect(HTTPProxyRequest("GET ftp://x/ HTTP/1.1\r\n\r\n")!.target == nil)
        #expect(HTTPProxyRequest("garbage\r\n\r\n") == nil)
    }
}
