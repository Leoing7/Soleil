import Darwin
import Foundation

/// The local end of `soleil-mcp`: a 0600 Unix socket in a 0700 folder of Soleil's Application
/// Support. Each connection is one MCP client speaking newline-delimited JSON-RPC (the bridge
/// copies its stdio here unchanged). Only processes of this user may connect.
public final class MCPSocketServer: @unchecked Sendable {
    public static let maximumLineLength = 1 << 20

    public let socketPath: String
    private let makeSession: @Sendable (MCPClientInfo) -> MCPProtocolSession
    private let onClose: @Sendable (MCPClientInfo) -> Void
    private let queue = DispatchQueue(label: "io.github.leoing7.soleil.mcp")
    private var listener: (any DispatchSourceRead)?
    private var connections: [UInt64: Connection] = [:]
    private var nextConnection: UInt64 = 0

    /// `~/Library/Application Support/Soleil/MCP/mcp.sock`
    public static func defaultSocketPath() -> String {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("Soleil/MCP/mcp.sock").path
    }

    public init(socketPath: String = MCPSocketServer.defaultSocketPath(),
                makeSession: @escaping @Sendable (MCPClientInfo) -> MCPProtocolSession,
                onClose: @escaping @Sendable (MCPClientInfo) -> Void) {
        self.socketPath = socketPath
        self.makeSession = makeSession
        self.onClose = onClose
    }

    deinit { stop() }

    public func start() throws {
        let fd = try Self.listen(at: socketPath)
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.accept(on: fd) }
        source.setCancelHandler { Darwin.close(fd) }
        queue.sync { listener = source }
        source.activate()
    }

    public func stop() {
        queue.sync {
            listener?.cancel()
            listener = nil
            for connection in connections.values { connection.close() }
            connections.removeAll()
        }
        unlink(socketPath)
    }

    /// Ends one client's connection (the user revoked it).
    public func disconnect(_ connection: UInt64) {
        queue.async { [weak self] in self?.connections[connection]?.close() }
    }

    static func listen(at path: String) throws -> Int32 {
        let directory = (path as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(directory, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == getuid() else {
            throw EngineControlError.setup("MCP 目录不安全")
        }
        if info.st_mode & 0o777 != 0o700 { chmod(directory, 0o700) }
        // A socket left by an earlier run (only a socket, never anything else).
        if lstat(path, &info) == 0 {
            guard (info.st_mode & S_IFMT) == S_IFSOCK else { throw EngineControlError.setup("MCP 套接字路径被占用") }
            unlink(path)
        }

        var address = sockaddr_un()
        let bytes = Array(path.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
            throw EngineControlError.setup("套接字路径过长")
        }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw EngineControlError.setup(String(cString: strerror(errno))) }
        let oldMask = umask(0o077)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        umask(oldMask)
        guard bound == 0, chmod(path, 0o600) == 0, Darwin.listen(fd, 8) == 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) >= 0, fcntl(fd, F_SETFL, O_NONBLOCK) >= 0 else {
            let reason = String(cString: strerror(errno))
            Darwin.close(fd)
            throw EngineControlError.setup(reason)
        }
        return fd
    }

    private func accept(on fd: Int32) {
        let client = Darwin.accept(fd, nil, nil)
        guard client >= 0 else { return }
        var uid: uid_t = 0
        var gid: gid_t = 0
        var pid: pid_t = 0
        var length = socklen_t(MemoryLayout<pid_t>.size)
        var noSIGPIPE: Int32 = 1
        var timeout = timeval(tv_sec: 10, tv_usec: 0)
        guard getpeereid(client, &uid, &gid) == 0, uid == getuid(),
              getsockopt(client, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0,
              setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSIGPIPE, socklen_t(MemoryLayout<Int32>.size)) == 0,
              setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0,
              fcntl(client, F_SETFD, FD_CLOEXEC) >= 0,
              fcntl(client, F_SETFL, 0) >= 0 else { // blocking: BSD accept() inherits O_NONBLOCK
            Darwin.close(client)
            return
        }
        nextConnection += 1
        let id = nextConnection
        let info = MCPClientInfo(connection: id, processID: pid)
        let session = makeSession(info)
        let connection = Connection(fd: client, session: session, queue: queue) { [weak self] in
            guard let self else { return }
            self.connections[id] = nil
            Task {
                let latest = await session.client
                self.onClose(latest)
            }
        }
        connections[id] = connection
        connection.start()
    }

    private final class Connection: @unchecked Sendable {
        let fd: Int32
        let session: MCPProtocolSession
        let queue: DispatchQueue
        let writer = DispatchQueue(label: "io.github.leoing7.soleil.mcp.writer")
        let reader: any DispatchSourceRead
        var buffer = Data()
        var discarding = false
        var closed = false
        let closed_: () -> Void

        init(fd: Int32, session: MCPProtocolSession, queue: DispatchQueue, onClose: @escaping () -> Void) {
            self.fd = fd
            self.session = session
            self.queue = queue
            closed_ = onClose
            reader = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        }

        func start() {
            reader.setEventHandler { [weak self] in self?.read() }
            let fd = fd
            let writer = writer
            reader.setCancelHandler { writer.async { Darwin.close(fd) } }
            reader.activate()
        }

        func close() {
            guard !closed else { return }
            closed = true
            shutdown(fd, SHUT_RDWR)
            reader.cancel()
            closed_()
        }

        private func read() {
            var chunk = [UInt8](repeating: 0, count: 65_536)
            let count = Darwin.read(fd, &chunk, chunk.count)
            if count < 0, errno == EINTR || errno == EAGAIN { return }
            guard count > 0 else { return close() }
            buffer.append(contentsOf: chunk.prefix(count))
            while let newline = buffer.firstIndex(of: 0x0a) {
                let line = Data(buffer[buffer.startIndex..<newline])
                buffer.removeSubrange(...newline)
                if discarding {
                    discarding = false
                    continue
                }
                let trimmed = line.last == 0x0d ? line.dropLast() : line
                guard !trimmed.isEmpty else { continue }
                handle(Data(trimmed))
            }
            if buffer.count > MCPSocketServer.maximumLineLength {
                buffer.removeAll()
                discarding = true
                send(MCPProtocolSession.error(id: .null, code: -32600, message: "Message too large"))
            }
        }

        private func handle(_ line: Data) {
            let session = session
            Task { [weak self] in
                guard let reply = await session.handle(line) else { return }
                self?.send(reply)
            }
        }

        private func send(_ message: Data) {
            var line = message
            line.append(0x0a)
            let bytes = line
            let fd = fd
            writer.async { [weak self] in
                let ok = bytes.withUnsafeBytes { raw -> Bool in
                    var offset = 0
                    while offset < raw.count {
                        let written = Darwin.write(fd, raw.baseAddress! + offset, raw.count - offset)
                        if written < 0, errno == EINTR { continue }
                        guard written > 0 else { return false }
                        offset += written
                    }
                    return true
                }
                if !ok, let self { self.queue.async { self.close() } }
            }
        }
    }
}
