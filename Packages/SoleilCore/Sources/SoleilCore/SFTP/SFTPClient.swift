import Darwin
import Foundation

/// Speaks SFTP over a byte stream, normally the stdin/stdout of `ssh -s … sftp`.
/// Requests may run concurrently and are matched to replies by id.
public final class SFTPClient: @unchecked Sendable {
    /// Request sizes; raised with OpenSSH's `limits@openssh.com` when the server offers it.
    public struct Limits: Equatable, Sendable {
        public var readLength: Int
        public var writeLength: Int
        /// Requests one transfer keeps in flight.
        public var outstandingRequests: Int

        /// What every SFTP server must accept.
        public static let minimum = Limits(readLength: 32 * 1024, writeLength: 32 * 1024, outstandingRequests: 64)

        static func fromServer(maxRead: UInt64, maxWrite: UInt64) -> Limits {
            func clamp(_ value: UInt64) -> Int {
                value == 0 ? 32 * 1024 : Int(min(max(value, 32 * 1024), 256 * 1024))
            }
            let read = clamp(maxRead)
            let write = clamp(maxWrite)
            // About 4 MiB in flight per transfer.
            let outstanding = max(4, min(64, (4 * 1024 * 1024) / max(read, write)))
            return Limits(readLength: read, writeLength: write, outstandingRequests: outstanding)
        }
    }

    /// Longest packet accepted from the server (a 256 KiB DATA reply plus headers fits easily).
    static let maxIncomingPacket = 1024 * 1024

    private let input: FileHandle
    private let output: FileHandle
    private let writeQueue = DispatchQueue(label: "io.github.leoing7.soleil.sftp.write")
    /// `input` was closed by `shutdown()`. Only touched on `writeQueue`.
    private var inputClosed = false
    private let lock = NSLock()
    private var nextID: UInt32 = 1
    private var pending: [UInt32: CheckedContinuation<SFTPResponse, any Error>] = [:]
    private var versionWaiter: CheckedContinuation<(UInt32, [String: Data]), any Error>?
    private var closedError: SFTPError?
    private var gotVersion = false
    private var storedLimits = Limits.minimum
    private var storedExtensions: [String: Data] = [:]

    /// - Parameters:
    ///   - input: written to; the server's stdin.
    ///   - output: read from; the server's stdout.
    public init(input: FileHandle, output: FileHandle) {
        self.input = input
        self.output = output
    }

    public var limits: Limits { lock.withLock { storedLimits } }

    /// Extension names the server announced, e.g. `limits@openssh.com`.
    public var extensions: Set<String> { lock.withLock { Set(storedExtensions.keys) } }

    /// Why the connection ended, once it has.
    public var closeReason: SFTPError? { lock.withLock { closedError } }

    // MARK: Handshake

    /// Sends INIT and waits for VERSION. Call once, before any request.
    public func start() async throws {
        SDLFreeRDPEngine.ignoreSIGPIPE()
        let thread = Thread { [self] in readLoop() }
        thread.name = "Soleil sftp reader"
        thread.start()

        let (version, extensions) = try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<(UInt32, [String: Data]), any Error>) in
            let refusal: SFTPError? = lock.withLock {
                if let closedError { return closedError }
                versionWaiter = continuation
                return nil
            }
            if let refusal {
                continuation.resume(throwing: refusal)
                return
            }
            send(SFTPWriter.packet(.initialize) { $0.uint32(3) })
        }
        guard version >= 3 else {
            shutdown()
            throw SFTPError.protocolViolation("服务器只支持 SFTP 版本 \(version)")
        }
        lock.withLock { storedExtensions = extensions }

        if extensions["limits@openssh.com"] != nil,
           case let .extendedReply(data)? = try? await request(.extended, { $0.string("limits@openssh.com") }) {
            var reader = SFTPReader(Array(data))
            if (try? reader.uint64()) != nil, let maxRead = try? reader.uint64(), let maxWrite = try? reader.uint64() {
                lock.withLock { storedLimits = .fromServer(maxRead: maxRead, maxWrite: maxWrite) }
            }
        }
    }

    /// Closes the server's stdin, which ends the sftp subsystem.
    public func shutdown() {
        writeQueue.async { [self] in
            inputClosed = true
            try? input.close()
        }
    }

    /// Fails every waiting and later request at once, without waiting for the stream to end.
    func abort() {
        fail(.connectionClosed)
    }

    // MARK: Operations

    /// The absolute, canonical form of `path`; `"."` gives the login directory.
    public func realPath(_ path: String) async throws -> String {
        let response = try await request(.realpath) { $0.string(path) }
        guard case let .name(names) = response, let first = names.first else { throw unexpected(response) }
        return first.filename
    }

    /// Attributes, following symlinks.
    public func stat(_ path: String) async throws -> SFTPAttributes {
        try attributes(try await request(.stat) { $0.string(path) })
    }

    /// Attributes of the path itself (a symlink is not followed).
    public func lstat(_ path: String) async throws -> SFTPAttributes {
        try attributes(try await request(.lstat) { $0.string(path) })
    }

    /// Whether anything (including a dangling symlink) exists at `path`.
    public func exists(_ path: String) async throws -> Bool {
        do {
            _ = try await lstat(path)
            return true
        } catch let error as SFTPError where error.isNoSuchFile {
            return false
        }
    }

    /// Entries of a directory without `.` and `..`, in server order.
    public func listDirectory(_ path: String) async throws -> [SFTPName] {
        let handle = try handle(try await request(.opendir) { $0.string(path) })
        var names: [SFTPName] = []
        do {
            while true {
                let response = try await request(.readdir) { $0.data(handle) }
                switch response {
                case let .name(batch):
                    names += batch.filter { $0.filename != "." && $0.filename != ".." }
                case .status(SFTPError.eofCode, _):
                    try? await closeHandle(handle)
                    return names
                default:
                    throw unexpected(response)
                }
            }
        } catch {
            try? await closeHandle(handle)
            throw error
        }
    }

    public func makeDirectory(_ path: String, permissions: UInt32? = 0o755) async throws {
        try ok(try await request(.mkdir) {
            $0.string(path)
            $0.attributes(SFTPAttributes(permissions: permissions))
        })
    }

    public func removeFile(_ path: String) async throws {
        try ok(try await request(.remove) { $0.string(path) })
    }

    public func removeDirectory(_ path: String) async throws {
        try ok(try await request(.rmdir) { $0.string(path) })
    }

    /// Plain SFTP rename: fails if `newPath` exists.
    public func rename(_ oldPath: String, to newPath: String) async throws {
        try ok(try await request(.rename) {
            $0.string(oldPath)
            $0.string(newPath)
        })
    }

    public func open(_ path: String, flags: SFTPOpenFlags,
                     attributes: SFTPAttributes = SFTPAttributes()) async throws -> Data {
        try handle(try await request(.open) {
            $0.string(path)
            $0.uint32(flags.rawValue)
            $0.attributes(attributes)
        })
    }

    public func closeHandle(_ handle: Data) async throws {
        try ok(try await request(.close) { $0.data(handle) })
    }

    /// Up to `length` bytes at `offset`; nil at end of file. Servers may return fewer bytes.
    public func read(_ handle: Data, offset: UInt64, length: Int) async throws -> Data? {
        let response = try await request(.read) {
            $0.data(handle)
            $0.uint64(offset)
            $0.uint32(UInt32(length))
        }
        switch response {
        case let .data(data): return data
        case .status(SFTPError.eofCode, _): return nil
        default: throw unexpected(response)
        }
    }

    public func write(_ handle: Data, offset: UInt64, data: Data) async throws {
        try ok(try await request(.write) {
            $0.data(handle)
            $0.uint64(offset)
            $0.data(data)
        })
    }

    public func setAttributes(_ handle: Data, _ attributes: SFTPAttributes) async throws {
        try ok(try await request(.fsetstat) {
            $0.data(handle)
            $0.attributes(attributes)
        })
    }

    /// Up to `limit` bytes from the start of a file (previews); `truncated` when it is longer.
    public func readPrefix(_ path: String, limit: Int) async throws -> (data: Data, truncated: Bool) {
        let handle = try await open(path, flags: .read)
        var data = Data()
        let chunk = limits.readLength
        do {
            while data.count < limit + 1 {
                guard let part = try await read(handle, offset: UInt64(data.count),
                                                length: min(chunk, limit + 1 - data.count)),
                      !part.isEmpty else { break }
                data.append(part)
            }
        } catch {
            try? await closeHandle(handle)
            throw error
        }
        try? await closeHandle(handle)
        let truncated = data.count > limit
        return (truncated ? data.prefix(limit) : data, truncated)
    }

    // MARK: Requests

    func request(_ type: SFTPPacketType, _ body: (inout SFTPWriter) -> Void) async throws -> SFTPResponse {
        let id: UInt32 = lock.withLock {
            let id = nextID
            nextID = nextID == UInt32.max ? 1 : nextID + 1
            return id
        }
        let packet = SFTPWriter.packet(type) { writer in
            writer.uint32(id)
            body(&writer)
        }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<SFTPResponse, any Error>) in
                let refusal: (any Error)? = lock.withLock {
                    if let closedError { return closedError }
                    if Task.isCancelled { return CancellationError() }
                    pending[id] = continuation
                    return nil
                }
                if let refusal {
                    continuation.resume(throwing: refusal)
                    return
                }
                send(packet)
            }
        } onCancel: {
            // The reply, when it comes, is dropped.
            self.resolve(id, .failure(CancellationError()))
        }
    }

    func ok(_ response: SFTPResponse) throws {
        guard case .status(0, _) = response else { throw unexpected(response) }
    }

    private func handle(_ response: SFTPResponse) throws -> Data {
        guard case let .handle(handle) = response else { throw unexpected(response) }
        return handle
    }

    private func attributes(_ response: SFTPResponse) throws -> SFTPAttributes {
        guard case let .attrs(attributes) = response else { throw unexpected(response) }
        return attributes
    }

    private func unexpected(_ response: SFTPResponse) -> SFTPError {
        if case let .status(code, message) = response, code != 0 { return .server(code: code, message: message) }
        return .protocolViolation("意外的回复")
    }

    private func send(_ packet: Data) {
        writeQueue.async { [self] in
            // A request made after shutdown(): a closed FileHandle raises (and ends the app)
            // when asked for its descriptor.
            guard !inputClosed else {
                fail(.connectionClosed)
                return
            }
            let fd = input.fileDescriptor
            let written: Bool = packet.withUnsafeBytes { raw in
                var offset = 0
                while offset < raw.count {
                    let count = Darwin.write(fd, raw.baseAddress! + offset, raw.count - offset)
                    if count < 0 && errno == EINTR { continue }
                    if count <= 0 { return false }
                    offset += count
                }
                return true
            }
            if !written { fail(.connectionClosed) }
        }
    }

    private func resolve(_ id: UInt32, _ result: Result<SFTPResponse, any Error>) {
        let continuation = lock.withLock { pending.removeValue(forKey: id) }
        continuation?.resume(with: result)
    }

    /// Ends every waiting request with `error`; later requests fail at once.
    private func fail(_ error: SFTPError) {
        let (waiters, version): ([CheckedContinuation<SFTPResponse, any Error>],
                                 CheckedContinuation<(UInt32, [String: Data]), any Error>?) = lock.withLock {
            if closedError == nil { closedError = error }
            defer {
                pending.removeAll()
                versionWaiter = nil
            }
            return (Array(pending.values), versionWaiter)
        }
        for waiter in waiters { waiter.resume(throwing: error) }
        version?.resume(throwing: error)
    }

    // MARK: Reading

    private func readLoop() {
        let fd = output.fileDescriptor
        let chunkSize = 256 * 1024
        var chunk = [UInt8](repeating: 0, count: chunkSize)
        var buffer: [UInt8] = []
        var start = 0
        while true {
            let count = chunk.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, chunkSize) }
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else {
                fail(.connectionClosed)
                return
            }
            buffer.append(contentsOf: chunk[0..<count])
            while buffer.count - start >= 4 {
                let length = buffer[start..<start + 4].reduce(0) { $0 << 8 | Int($1) }
                guard length > 0, length <= Self.maxIncomingPacket else {
                    fail(.protocolViolation(Self.describeBadLength(buffer[start..<min(buffer.count, start + 64)],
                                                                   beforeVersion: !lock.withLock { gotVersion })))
                    return
                }
                guard buffer.count - start - 4 >= length else { break }
                let body = Array(buffer[start + 4..<start + 4 + length])
                start += 4 + length
                do {
                    try dispatch(body)
                } catch {
                    fail(error)
                    return
                }
            }
            if start == buffer.count {
                buffer.removeAll(keepingCapacity: true)
                start = 0
            } else if start > 1024 * 1024 {
                buffer.removeFirst(start)
                start = 0
            }
        }
    }

    private func dispatch(_ body: [UInt8]) throws(SFTPError) {
        if body.first == SFTPPacketType.version.rawValue {
            var reader = SFTPReader(body)
            _ = try reader.byte()
            let version = try reader.uint32()
            var extensions: [String: Data] = [:]
            while !reader.isAtEnd {
                let name = try reader.string()
                extensions[name] = try reader.data()
            }
            let waiter: CheckedContinuation<(UInt32, [String: Data]), any Error>? = lock.withLock {
                gotVersion = true
                defer { versionWaiter = nil }
                return versionWaiter
            }
            waiter?.resume(returning: (version, extensions))
            return
        }
        let (id, response) = try SFTPResponse.parse(body)
        resolve(id, .success(response))
    }

    /// A login script that prints text (e.g. `echo` in `.bashrc`) corrupts the
    /// stream before the first packet; say so instead of "packet too long".
    static func describeBadLength(_ head: ArraySlice<UInt8>, beforeVersion: Bool) -> String {
        let printable = head.prefix(4).allSatisfy { (0x20..<0x7F).contains($0) || $0 == 0x0A || $0 == 0x0D || $0 == 0x09 }
        if beforeVersion && printable {
            let text = String(decoding: head, as: UTF8.self)
                .split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
            return "服务器在 SFTP 数据前输出了“\(text)”，请检查登录脚本（如 .bashrc）的输出。"
        }
        return "数据包长度无效"
    }
}
