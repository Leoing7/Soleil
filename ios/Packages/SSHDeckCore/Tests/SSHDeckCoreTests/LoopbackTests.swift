#if os(macOS)
import Darwin
import Foundation
import Testing
@testable import SSHDeckCore

struct LoopbackTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["SSHDECK_IOS_V060_ROOT"] != nil))
    func desktopV060PairWithoutNotebook() async throws {
        let root = try #require(ProcessInfo.processInfo.environment["SSHDECK_IOS_V060_ROOT"])
        let fixture = try LoopbackFixture(sender: root, coreTests: false)
        defer { fixture.close() }
        let manifest = try await fixture.manifest()
        let transfer = try await PairTransfer.receive(manifest.uri, allowLoopback: true)
        let config = try DeckConfiguration(vault: MemoryVault())
        let counts = try await config.importPair(transfer)
        #expect(counts.hosts == 3 && counts.tunnels == 1 && counts.knownHosts == 3)
        #expect(counts.credentials == 3 && counts.notebook == 0)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["SSHDECK_RUN_LOOPBACK"] == "1"))
    func desktopPairPasswordPTYFilesMonitorJumpAndRemoteCore() async throws {
        let fixture = try LoopbackFixture()
        defer { fixture.close() }
        let manifest = try await fixture.manifest()
        let configuration = try DeckConfiguration(vault: MemoryVault())
        let transfer = try await PairTransfer.receive(manifest.uri, allowLoopback: true)
        #expect(transfer.summary.hosts == 3)
        #expect(transfer.summary.notebook == 3)
        #expect(transfer.summary.hasCredentials)
        let imported = try await configuration.importPair(transfer)
        #expect(imported.hosts == 3 && imported.knownHosts == 3 && imported.notebook == 3)
        #expect(imported.credentials == 4)
        guard try await configuration.notebookSecret("credential")?.isEmpty == false else {
            throw TestFailure.fixture
        }

        let transport = SSHTransport(configuration: configuration) { _ in
            Issue.record("An already pinned server prompted for trust")
            return false
        }
        do {
            try await passwordRoundTrip(transport)
            try await sessionRoundTrip(transport)
            try await jumpAndForward(transport, echoPort: manifest.echoPort)
            try await remoteRoundTrip(transport)
        } catch {
            try? await transport.shutdown()
            throw error
        }
        try await transport.shutdown()

        let keyTransport = SSHTransport(configuration: configuration) { prompt in
            prompt.address.hasPrefix("127.0.0.1:") && prompt.fingerprint.hasPrefix("SHA256:")
        }
        do {
            try await keyRoundTrips(manifest.keys, configuration: configuration, transport: keyTransport)
        } catch {
            try? await keyTransport.shutdown()
            throw error
        }
        try await keyTransport.shutdown()
    }

    private func sessionRoundTrip(_ transport: SSHTransport) async throws {
        let (events, sink) = AsyncStream<TerminalEvent>.makeStream(bufferingPolicy: .bufferingNewest(64))
        let sessions = TerminalSessions(transport: transport, emit: { sink.yield($0) })
        let terminal = try await sessions.open(hostID: "jobs", size: .init())
        #expect(terminal.tmux == "ssh-deck")
        let timeout = Task {
            try? await Task.sleep(for: .seconds(5))
            sink.finish()
        }
        defer { timeout.cancel(); sink.finish() }
        try await sessions.attach(terminal.sid)
        try await sessions.write(Data("session-fixture\r".utf8), to: terminal.sid)
        var text = ""
        for await update in events {
            guard case .output(let packet) = update, let bytes = Data(base64Encoded: packet.data) else { continue }
            text += String(decoding: bytes, as: UTF8.self)
            await sessions.acknowledge(packet.seq)
            if text.contains("session-fixture") { break }
        }
        #expect(text.contains("welcome to fake tmux"))
        #expect(text.contains("session-fixture"))
        await sessions.suspend()
        #expect(await sessions.list().first?.status == "closed")
        await sessions.resume()
        #expect(await sessions.list().first?.status == "open")
        await sessions.close(terminal.sid)
    }

    private func passwordRoundTrip(_ transport: SSHTransport) async throws {
        let connection = try await transport.connect(to: "primary")
        defer { connection.close() }
        let terminal = try await connection.terminal()
        defer { terminal.close() }
        var events = terminal.output.makeAsyncIterator()
        let timer = terminal.channel.eventLoop.scheduleTask(in: .seconds(5)) { terminal.close() }
        defer { timer.cancel() }
        try await terminal.resize(.init(columns: 96, rows: 28))
        try await terminal.write(Data("native-pty-echo\r".utf8))
        var output = ""
        while !output.contains("native-pty-echo"), let item = try await events.next() {
            if case .bytes(let bytes) = item { output += String(decoding: bytes, as: UTF8.self) }
        }
        #expect(output.contains("welcome to fake sshd"))
        #expect(output.contains("native-pty-echo"))

        let listing = try await connection.listFiles()
        #expect(listing.path == "/home/tester")
        #expect(listing.entries.contains { $0.name == "README.md" && $0.type == "-" })
        #expect(listing.entries.contains { $0.name == "projects" && $0.type == "d" })
        let text = try await connection.readText(at: "/home/tester/README.md")
        #expect(text.text.contains("SSH Deck fixture"))
        #expect(!text.truncated)
        let image = try await connection.readImage(at: "/home/tester/fixture.png")
        #expect(image.mime == "image/png")
        try await connection.writeText("第一版\n", at: "/home/tester/roundtrip.txt")
        try await connection.writeText("更新后的文本\n", at: "/home/tester/roundtrip.txt")
        #expect(try await connection.readText(at: "/home/tester/roundtrip.txt").text == "更新后的文本\n")

        let disks = try await ServerDisks.list(connection)
        #expect(disks.first?.kind == "system" && disks.first?.release == nil)
        let mounted = try await ServerDisks.change(connection, action: "mount", target: "/dev/sdc1", confirmed: false) {}
        #expect(mounted.contains { $0.release == .init(action: "unmount", target: "/dev/sdc1") })
        await #expect(throws: ServerDisks.Failure.stale) {
            try await ServerDisks.change(connection, action: "mount", target: "/dev/sdc1", confirmed: false) {}
        }
        let unmounted = try await ServerDisks.change(connection, action: "unmount", target: "/dev/sdc1", confirmed: true) {}
        #expect(unmounted.contains { $0.device == "/dev/sdc1" && $0.canMount })

        let sample = try MonitorSample.parse(connectionOutput: try await connection.execute(ReadOnlyCommand.monitor.rawValue))
        #expect(sample.cpu?.total == 60)
        #expect(sample.mem?.used == 6 * 1024 * 1024 * 1024)
        #expect(sample.load.first == 0.42)
        #expect(try await connection.execute(ReadOnlyCommand.ports.rawValue).checkedText().contains("5432"))
        #expect(try await connection.execute(ReadOnlyCommand.containers.rawValue).checkedText().contains("api-worker"))
    }

    private func jumpAndForward(_ transport: SSHTransport, echoPort: Int) async throws {
        let connection = try await transport.connect(to: "primary", via: ["staging", "jobs"])
        defer { connection.close() }
        #expect(try await connection.readText(at: "/home/tester/README.md").text.contains("test home"))
        let forward = try await connection.forward(localPort: 0, to: "127.0.0.1", port: echoPort)
        defer { forward.close() }
        #expect(try await Task.detached { try echo(localPort: forward.port) }.value == "native-forward")
        #expect(forward.live.session.down == 14 && forward.live.session.up == 14)
        forward.close()
        #expect(forward.live.active == 0 && forward.live.session.down == 0)
    }

    private func remoteRoundTrip(_ transport: SSHTransport) async throws {
        let remote = RemoteCoreClient(transport: transport)
        let initial = try await remote.request(.status, hostID: "primary")
        #expect(initial.version == "0.7.0")
        #expect(initial.tunnels.first?.want == false)
        let running = try await remote.request(.start("remote-fixture"), hostID: "primary")
        #expect(running.tunnels.first?.status == "running")
        #expect(try await remote.request(.status, hostID: "primary").tunnels.first?.want == true)
        let stopped = try await remote.request(.stop("remote-fixture"), hostID: "primary")
        #expect(stopped.tunnels.first?.want == false)
    }

    private func keyRoundTrips(_ keys: [LoopbackFixture.Identity], configuration: DeckConfiguration,
                               transport: SSHTransport) async throws {
        #expect(keys.map(\.host.id) == ["ed25519", "ecdsa", "rsa"])
        for identity in keys {
            var host = identity.host
            host.auth = "key"
            try await configuration.saveHost(host, secrets: [.privateKey: identity.privateKey, .passphrase: identity.passphrase])
            let connection = try await transport.connect(to: host.id)
            defer { connection.close() }
            let output = try await connection.execute("echo public-key-fixture")
            #expect(try output.checkedText().contains("public-key-fixture"))
            #expect(await configuration.pin(for: host.address) != nil)
        }
        let identity = try #require(keys.first.map { HostProfile(id: $0.host.id, host: $0.host.host, port: $0.host.port,
                                                                username: $0.host.username, auth: "key") })
        try await configuration.saveHost(identity, secrets: [.passphrase: UUID().uuidString])
        await #expect(throws: SSHFailure.keyDecryption) { _ = try await transport.connect(to: identity.id) }
    }
}

private extension MonitorSample {
    static func parse(connectionOutput: CommandResult) throws -> MonitorSample {
        try parse(connectionOutput.checkedText())
    }
}

private enum TestFailure: Error { case fixture, network }

private final class LoopbackFixture {
    struct Identity: Decodable {
        let host: HostProfile
        let privateKey: String
        let passphrase: String
    }

    struct Manifest: Decodable {
        let uri: String
        let echoPort: Int
        let keys: [Identity]
    }

    private let process = Process()
    private let port: Int

    init(sender: String? = nil, coreTests: Bool = true) throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let runtime = root.appendingPathComponent("Fixtures/loopback.cjs")
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", runtime.path] + (coreTests ? ["--core-tests"] : [])
        var environment = ProcessInfo.processInfo.environment
        environment["NODE_PATH"] = environment["SSHDECK_IOS_NODE_PATH"] ?? root.deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ssh-deck/node_modules").path
        if let sender { environment["SSHDECK_IOS_PAIR_SENDER"] = sender }
        process.environment = environment
        let pipe = Pipe()
        process.standardOutput = pipe
        try process.run()
        do {
            var line = Data()
            var chunk = [UInt8](repeating: 0, count: 512)
            while line.count < 512 {
                let count = chunk.withUnsafeMutableBytes {
                    Darwin.read(pipe.fileHandleForReading.fileDescriptor, $0.baseAddress, $0.count)
                }
                guard count > 0 else { break }
                line.append(contentsOf: chunk.prefix(count))
                if line.contains(10) { break }
            }
            struct Header: Decodable { let port: Int }
            port = try JSONDecoder().decode(Header.self, from: line).port
        } catch {
            if process.isRunning { process.terminate() }
            throw TestFailure.fixture
        }
    }

    func manifest() async throws -> Manifest {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 5
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        guard let url = URL(string: "http://127.0.0.1:\(port)/manifest") else { throw TestFailure.fixture }
        let (bytes, response) = try await session.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw TestFailure.fixture }
        return try JSONDecoder().decode(Manifest.self, from: bytes)
    }

    func close() {
        if process.isRunning { process.terminate(); process.waitUntilExit() }
    }
}

private func echo(localPort: Int) throws -> String {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw TestFailure.network }
    defer { _ = Darwin.close(fd) }
    var timeout = timeval(tv_sec: 5, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = in_port_t(localPort).bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
    guard result == 0 else { throw TestFailure.network }
    let text = Array("native-forward".utf8)
    let sent = text.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
    guard sent == text.count else { throw TestFailure.network }
    var output = [UInt8](repeating: 0, count: text.count)
    let count = output.withUnsafeMutableBytes { Darwin.recv(fd, $0.baseAddress, $0.count, MSG_WAITALL) }
    guard count == text.count else { throw TestFailure.network }
    return String(decoding: output, as: UTF8.self)
}
#endif
