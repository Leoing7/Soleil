import Foundation

public struct TerminalSessionView: Codable, Equatable, Sendable {
    public var sid: String
    public var hostId: String
    public var title: String
    public var env: String?
    public var tmux: String?
    public var status: String
    public var lost: Bool
    public var error: String?
}

public struct TerminalOutput: Codable, Sendable {
    public let sid: String
    public let seq: Int
    public let data: String
}

public enum TerminalEvent: Sendable {
    case sessions([TerminalSessionView])
    case output(TerminalOutput)
    case exit(String)
}

public actor TerminalSessions {
    private struct Session {
        var view: TerminalSessionView
        var size: TerminalSize
        var ticket = UUID()
        var connection: SSHConnection?
        var stream: SSHStream?
        var consumer: Task<Void, Never>?
        var bytes = Data()
        var resume = false

        mutating func stop() {
            ticket = UUID()
            consumer?.cancel()
            consumer = nil
            stream?.close()
            stream = nil
            connection?.close()
            connection = nil
        }
    }

    private let transport: SSHTransport
    private let emit: @Sendable (TerminalEvent) -> Void
    private var active = true
    private var sessions: [Session] = []
    private var attached: String?
    private var sent = 0
    private var sequence = 0
    private var pending: Int?
    private static let historyLimit = 256 * 1024

    public init(transport: SSHTransport, emit: @escaping @Sendable (TerminalEvent) -> Void) {
        self.transport = transport
        self.emit = emit
    }

    public func list() -> [TerminalSessionView] { sessions.map(\.view) }

    public func open(hostID: String, size: TerminalSize) async throws -> TerminalSessionView {
        guard active, sessions.count < 12 else { throw SSHFailure.unsupported }
        let host = try await transport.configuration.snapshot().host(hostID)
        guard active, sessions.count < 12 else { throw SSHFailure.unsupported }
        let sid = UUID().uuidString
        let view = TerminalSessionView(sid: sid, hostId: hostID, title: host.title, env: host.env,
                                       tmux: host.tmux == true ? (host.tmuxName ?? "ssh-deck") : nil,
                                       status: "connecting", lost: false)
        sessions.append(Session(view: view, size: size))
        publish()
        do {
            return try await connect(sid, reconnecting: false)
        } catch {
            if let index = index(sid), !sessions[index].resume { close(sid) }
            throw error
        }
    }

    public func reconnect(_ sid: String) async throws -> TerminalSessionView {
        guard let index = index(sid) else { throw SSHFailure.closed }
        if sessions[index].view.status == "open" { return sessions[index].view }
        guard sessions[index].view.status == "closed", active else { throw SSHFailure.closed }
        return try await connect(sid, reconnecting: true)
    }

    public func close(_ sid: String) {
        guard let index = index(sid) else { return }
        if attached == sid { detach() }
        var dead = sessions.remove(at: index)
        dead.stop()
        publish()
    }

    public func attach(_ sid: String) throws {
        guard active, let index = index(sid), sessions[index].view.status == "open" else { throw SSHFailure.closed }
        detach()
        attached = sid
        flush()
    }

    public func detach() {
        attached = nil
        pending = nil
        sent = 0
    }

    public func acknowledge(_ seq: Int) {
        guard pending == seq else { return }
        pending = nil
        flush()
    }

    public func write(_ data: Data, to sid: String) async throws {
        guard active, let index = index(sid), let stream = sessions[index].stream else { throw SSHFailure.closed }
        try await stream.write(data)
    }

    public func resize(_ size: TerminalSize, sid: String) async throws {
        guard let index = index(sid) else { return }
        sessions[index].size = size
        if let stream = sessions[index].stream { try await stream.resize(size) }
    }

    public func suspend(clearHistory: Bool = false) {
        active = false
        detach()
        for index in sessions.indices {
            let running = sessions[index].view.status != "closed"
            if running {
                sessions[index].resume = true
                sessions[index].view.status = "closed"
                sessions[index].view.lost = true
            }
            sessions[index].stop()
            if clearHistory { sessions[index].bytes = Data() }
        }
        publish()
    }

    public func resume() async {
        active = true
        let saved = sessions.filter(\.resume).map(\.view.sid)
        for sid in saved {
            guard active, let index = index(sid), sessions[index].resume else { continue }
            _ = try? await connect(sid, reconnecting: true)
        }
    }

    private func connect(_ sid: String, reconnecting: Bool) async throws -> TerminalSessionView {
        guard active, let index = index(sid) else { throw SSHFailure.closed }
        let ticket = UUID()
        sessions[index].ticket = ticket
        sessions[index].view.status = reconnecting ? "reconnecting" : "connecting"
        sessions[index].view.error = nil
        sessions[index].resume = false
        let (hostID, size) = (sessions[index].view.hostId, sessions[index].size)
        publish()
        do {
            let connection = try await transport.connect(to: hostID)
            do {
                let stream = try await connection.terminal(size: size)
                guard active, let index = self.index(sid), sessions[index].ticket == ticket else {
                    stream.close()
                    throw SSHFailure.closed
                }
                sessions[index].connection = connection
                sessions[index].stream = stream
                sessions[index].view.status = "open"
                sessions[index].view.lost = false
                if reconnecting {
                    sessions[index].bytes.append(contentsOf: "\r\n—— 会话已重连 ——\r\n".utf8)
                }
                sessions[index].consumer = Task { [weak self] in
                    do {
                        for try await item in stream.output {
                            if Task.isCancelled { return }
                            await self?.consume(item, sid: sid, ticket: ticket)
                        }
                    } catch {}
                    await self?.didExit(sid, ticket: ticket)
                }
                publish()
                return sessions[index].view
            } catch {
                connection.close()
                throw error
            }
        } catch {
            if let index = self.index(sid), sessions[index].ticket == ticket {
                sessions[index].view.status = "closed"
                sessions[index].view.lost = true
                sessions[index].view.error = error.localizedDescription
                publish()
            }
            throw error
        }
    }

    private func consume(_ message: SSHOutput, sid: String, ticket: UUID) {
        guard let index = index(sid), sessions[index].ticket == ticket else { return }
        switch message {
        case .bytes(let bytes), .stderr(let bytes):
            sessions[index].bytes.append(bytes)
            let excess = sessions[index].bytes.count - Self.historyLimit
            if excess > 0 {
                sessions[index].bytes = Data(sessions[index].bytes.dropFirst(excess))
                if attached == sid { sent = max(0, sent - excess) }
            }
            if attached == sid { flush() }
        case .exit: break
        }
    }

    private func didExit(_ sid: String, ticket: UUID) {
        guard let index = index(sid), sessions[index].ticket == ticket else { return }
        if attached == sid { detach() }
        sessions[index].stop()
        sessions[index].view.status = "closed"
        sessions[index].view.lost = true
        emit(.exit(sid))
        publish()
    }

    private func flush() {
        guard pending == nil, let sid = attached, let index = index(sid), sent < sessions[index].bytes.count else {
            return
        }
        let bytes = sessions[index].bytes.dropFirst(sent).prefix(32768)
        sent += bytes.count
        sequence += 1
        pending = sequence
        emit(.output(TerminalOutput(sid: sid, seq: sequence, data: bytes.base64EncodedString())))
    }

    private func index(_ sid: String) -> Int? { sessions.firstIndex(where: { $0.view.sid == sid }) }
    private func publish() { emit(.sessions(list())) }
}
