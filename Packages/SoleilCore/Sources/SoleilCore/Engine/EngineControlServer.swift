import Darwin
import Foundation
import Synchronization

public enum EngineControlError: Error, Equatable, LocalizedError {
    case setup(String)
    case disconnected
    case timedOut
    case invalidReply
    case remoteAppNotReady
    case rejected
    case textTooLong
    /// `capture`: the server stopped sending output (the window is hidden or minimized).
    case screenPaused
    /// The engine does not support this command in the session's mode.
    case unsupported
    /// AI input commands: the engine's own reason (`revoked`, `stale-layout`, `busy`, …).
    case refused(String)

    public var errorDescription: String? {
        switch self {
        case let .setup(reason): return "无法建立会话控制通道：\(reason)"
        case .disconnected: return "会话引擎的控制通道已断开"
        case .timedOut: return "等待会话引擎回复超时"
        case .invalidReply: return "会话引擎回复格式有误"
        case .remoteAppNotReady: return "远程程序会话还未就绪，请稍后再试"
        case .rejected: return "会话引擎未执行这条命令"
        case .textTooLong: return "每次最多发送 4096 个 Unicode 字符"
        case .screenPaused: return "会话窗口被隐藏或最小化，远端已暂停发送画面"
        case .unsupported: return "这个会话不支持这条命令"
        case let .refused(reason): return "会话引擎拒绝了这条命令（\(reason)）"
        }
    }
}

/// One private listener per bundled engine. Only the exact child PID can use it.
///
/// Requests are written as soon as they are sent and each waits for the reply with its own ID,
/// so a long `type-text` does not hold up a screenshot or a RemoteApp launch behind it.
/// Commands that use one engine slot (typing, pixel alignment) still go one at a time.
public final class EngineControlServer: @unchecked Sendable {
    public let directory: URL
    public let socketPath: String

    static let maximumLineLength = 65_536
    /// Requests that have been answered on our side (timed out or cancelled) but whose reply has
    /// not come back yet; the oldest are forgotten past this.
    static let maximumOrphans = 64
    /// How long a timed-out request may keep its slot while waiting for a late reply.
    static let orphanLifetime: DispatchTimeInterval = .seconds(60)

    private let queue = DispatchQueue(label: "io.github.leoing7.soleil.engine-control")
    private let lock = NSLock()
    private let listener: any DispatchSourceRead
    private var expectedPID: pid_t = 0
    private var client: Int32 = -1
    private var stopped = false

    // Everything below is confined to `queue`.
    private var nextID: UInt64 = 0
    private var peer: Peer?
    private var requests: [UInt64: Request] = [:]
    private var orphans: [UInt64] = []
    private var laneHolder: [Lane: UInt64] = [:]
    private var laneWaiting: [Lane: [UInt64]] = [:]

    private enum Lane { case typing, pixelAlignment, aiInput }

    private enum Stage { case waitingForLane, queued, writing, sent }

    private struct Request {
        let command: EngineControlCommand
        let lane: Lane?
        var stage: Stage
        var continuation: CheckedContinuation<EngineControlReply, Error>?
        var timer: (any DispatchSourceTimer)?
    }

    /// The connected engine: its socket, the read source, and the frames still to write.
    private final class Peer {
        let fd: Int32
        let reader: any DispatchSourceRead
        var writer: (any DispatchSourceWrite)?
        var frames: [(id: UInt64, bytes: Data)] = []
        /// Bytes of `frames[0]` already written.
        var written = 0
        var replyBytes = Data()
        private var openSources = 1

        init(fd: Int32, reader: any DispatchSourceRead) {
            self.fd = fd
            self.reader = reader
        }

        /// The socket is closed once every source on it has finished cancelling.
        func sourceDidCancel() {
            openSources -= 1
            if openSources == 0 { Darwin.close(fd) }
        }

        func addSource() { openSources += 1 }
    }

    public init(baseDirectory: URL = FileManager.default.temporaryDirectory) throws {
        directory = try SSHTunnel.makePrivateDirectory(base: baseDirectory)
        socketPath = directory.appendingPathComponent("control").path
        let fd: Int32
        do {
            fd = try Self.listen(at: socketPath)
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
        listener = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        listener.setEventHandler { [weak self] in self?.acceptPeer(on: fd) }
        listener.setCancelHandler { Darwin.close(fd) }
        listener.activate()
    }

    deinit {
        stop()
        if let peer {
            peer.writer?.cancel()
            peer.reader.cancel()
        }
    }

    public func expect(processID: Int32) {
        lock.withLock { expectedPID = processID }
    }

    public var isConnected: Bool {
        lock.withLock { !stopped && client >= 0 }
    }

    public func stop() {
        let alreadyStopped = lock.withLock {
            let alreadyStopped = stopped
            stopped = true
            if client >= 0 { shutdown(client, SHUT_RDWR) }
            return alreadyStopped
        }
        guard !alreadyStopped else { return }
        listener.cancel()
        queue.async { [weak self] in self?.closePeer() }
        try? FileManager.default.removeItem(at: directory)
    }

    public func send(_ command: EngineControlCommand, timeout: Duration = .seconds(5)) async throws {
        _ = try await request(command, timeout: timeout)
    }

    /// Like `send`, returning the engine's successful reply (with `capture` metadata).
    public func request(_ command: EngineControlCommand,
                        timeout: Duration = .seconds(5)) async throws -> EngineControlReply {
        if case let .typeText(text) = command, text.unicodeScalars.count > 4096 || text.utf8.contains(0) {
            throw EngineControlError.textTooLong
        }
        try Task.checkCancellation()
        let token = Mutex<(cancelled: Bool, id: UInt64?)>((false, nil))
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: CheckedContinuation<EngineControlReply, Error>) in
                queue.async {
                    self.start(command, timeout: timeout, reply: reply, token: token)
                }
            }
        } onCancel: {
            let id = token.withLock { state -> UInt64? in
                state.cancelled = true
                return state.id
            }
            if let id {
                queue.async { [weak self] in self?.finish(id, .failure(CancellationError())) }
            }
        }
    }

    // MARK: Requests

    private func start(_ command: EngineControlCommand, timeout: Duration,
                       reply: CheckedContinuation<EngineControlReply, Error>,
                       token: borrowing Mutex<(cancelled: Bool, id: UInt64?)>) {
        nextID &+= 1
        let id = nextID
        let cancelled = token.withLock { state -> Bool in
            state.id = id
            return state.cancelled
        }
        if cancelled { return reply.resume(throwing: CancellationError()) }
        guard peer != nil, lock.withLock({ !stopped && client >= 0 }) else {
            return reply.resume(throwing: EngineControlError.disconnected)
        }
        guard timeout > .zero else { return reply.resume(throwing: EngineControlError.timedOut) }

        let lane = Self.lane(for: command)
        var request = Request(command: command, lane: lane, stage: .queued, continuation: reply)
        request.timer = makeTimer(after: Self.interval(timeout)) { [weak self] in
            self?.finish(id, .failure(EngineControlError.timedOut))
        }
        if let lane, laneHolder[lane] != nil {
            request.stage = .waitingForLane
            requests[id] = request
            laneWaiting[lane, default: []].append(id)
            return
        }
        if let lane { laneHolder[lane] = id }
        requests[id] = request
        enqueueFrame(id)
    }

    private static func lane(for command: EngineControlCommand) -> Lane? {
        switch command {
        case .typeText: return .typing
        case .pixelAlign: return .pixelAlignment
        case .aiInput: return .aiInput
        default: return nil
        }
    }

    private static func isAICommand(_ command: EngineControlCommand) -> Bool {
        switch command {
        case .aiGrant, .aiRevoke, .aiInput: return true
        default: return false
        }
    }

    private func enqueueFrame(_ id: UInt64) {
        guard let request = requests[id], let peer else { return }
        do {
            var bytes = try JSONEncoder().encode(EngineControlRequest(id: id, command: request.command))
            bytes.append(0x0a)
            peer.frames.append((id, bytes))
        } catch {
            finish(id, .failure(EngineControlError.invalidReply))
            return
        }
        flush()
    }

    /// Ends a request once: with its reply, or early with a timeout, a cancellation or a
    /// closed connection. A request already on the wire keeps its lane until the engine
    /// answers it, so typing never overlaps.
    private func finish(_ id: UInt64, _ result: Result<EngineControlReply, Error>, fromReply: Bool = false) {
        guard var request = requests[id] else { return }
        request.timer?.cancel()
        request.timer = nil
        if let continuation = request.continuation {
            request.continuation = nil
            continuation.resume(with: result)
        }

        switch request.stage {
        case .waitingForLane:
            requests[id] = nil
            if let lane = request.lane { laneWaiting[lane]?.removeAll { $0 == id } }
        case .queued:
            requests[id] = nil
            peer?.frames.removeAll { $0.id == id }
            releaseLane(of: id, request.lane)
        case .writing, .sent:
            if fromReply {
                requests[id] = nil
                orphans.removeAll { $0 == id }
                releaseLane(of: id, request.lane)
            } else {
                // The engine has (part of) the request: wait for its reply, which we drop.
                request.timer = makeTimer(after: Self.orphanLifetime) { [weak self] in
                    self?.forgetOrphan(id)
                }
                requests[id] = request
                orphans.append(id)
                if orphans.count > Self.maximumOrphans { forgetOrphan(orphans[0]) }
            }
        }
    }

    private func forgetOrphan(_ id: UInt64) {
        orphans.removeAll { $0 == id }
        guard let request = requests[id], request.continuation == nil else { return }
        request.timer?.cancel()
        if request.stage == .writing { return } // still owns the stream; flush() finishes it
        requests[id] = nil
        releaseLane(of: id, request.lane)
    }

    private func releaseLane(of id: UInt64, _ lane: Lane?) {
        guard let lane, laneHolder[lane] == id else { return }
        laneHolder[lane] = nil
        while var waiting = laneWaiting[lane], !waiting.isEmpty {
            let next = waiting.removeFirst()
            laneWaiting[lane] = waiting
            guard requests[next] != nil else { continue }
            requests[next]?.stage = .queued
            laneHolder[lane] = next
            enqueueFrame(next)
            return
        }
    }

    private func makeTimer(after interval: DispatchTimeInterval,
                           _ fire: @escaping () -> Void) -> any DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + interval)
        timer.setEventHandler(handler: fire)
        timer.activate()
        return timer
    }

    private static func interval(_ duration: Duration) -> DispatchTimeInterval {
        let parts = duration.components
        let nanoseconds = parts.seconds.multipliedReportingOverflow(by: 1_000_000_000)
        guard !nanoseconds.overflow else { return .never }
        return .nanoseconds(Int(clamping: nanoseconds.partialValue + parts.attoseconds / 1_000_000_000))
    }

    // MARK: Socket

    private static func listen(at path: String) throws -> Int32 {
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
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0, chmod(path, 0o600) == 0, Darwin.listen(fd, 4) == 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) >= 0, fcntl(fd, F_SETFL, O_NONBLOCK) >= 0 else {
            let reason = String(cString: strerror(errno))
            Darwin.close(fd)
            throw EngineControlError.setup(reason)
        }
        return fd
    }

    private func acceptPeer(on fd: Int32) {
        let accepted = accept(fd, nil, nil)
        guard accepted >= 0 else { return }
        var keepPeer = false
        defer { if !keepPeer { Darwin.close(accepted) } }
        var pid: pid_t = 0
        var length = socklen_t(MemoryLayout<pid_t>.size)
        guard getsockopt(accepted, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0, pid > 0 else { return }

        // Process.run() publishes its PID just after the child starts.
        for _ in 0..<25 where lock.withLock({ expectedPID == 0 && !stopped }) { usleep(20_000) }
        var noSIGPIPE: Int32 = 1
        guard setsockopt(accepted, SOL_SOCKET, SO_NOSIGPIPE, &noSIGPIPE, socklen_t(MemoryLayout<Int32>.size)) == 0,
              fcntl(accepted, F_SETFD, FD_CLOEXEC) >= 0, fcntl(accepted, F_SETFL, O_NONBLOCK) >= 0 else { return }
        keepPeer = lock.withLock {
            guard !stopped, expectedPID == pid, client < 0 else { return false }
            client = accepted
            return true
        }
        guard keepPeer else { return }
        let reader = DispatchSource.makeReadSource(fileDescriptor: accepted, queue: queue)
        let peer = Peer(fd: accepted, reader: reader)
        reader.setEventHandler { [weak self, weak peer] in
            guard let self, let peer, self.peer === peer else { return }
            self.readReplies()
        }
        reader.setCancelHandler { peer.sourceDidCancel() }
        self.peer = peer
        reader.activate()
    }

    /// Ends the connection and every request on it.
    private func closePeer(_ error: EngineControlError = .disconnected) {
        lock.withLock { client = -1 }
        guard let peer else { return }
        self.peer = nil
        peer.writer?.cancel()
        peer.reader.cancel()
        let ids = Array(requests.keys).sorted()
        for id in ids {
            guard var request = requests[id] else { continue }
            request.timer?.cancel()
            requests[id] = nil
            request.continuation?.resume(throwing: error)
            request.continuation = nil
        }
        orphans.removeAll()
        laneHolder.removeAll()
        laneWaiting.removeAll()
    }

    /// Writes queued frames in order; a frame that has started always finishes, so the
    /// engine never sees half a request followed by another.
    private func flush() {
        guard let peer else { return }
        while let frame = peer.frames.first {
            let remaining = frame.bytes.count - peer.written
            let length = frame.bytes.withUnsafeBytes { data in
                Darwin.write(peer.fd, data.baseAddress! + peer.written, remaining)
            }
            if length < 0 && (errno == EINTR) { continue }
            if length < 0 && errno == EAGAIN { break }
            guard length > 0 else { return closePeer() }
            // From the first byte on, the engine will see this request.
            if requests[frame.id]?.stage == .queued { requests[frame.id]?.stage = .writing }
            peer.written += length
            guard peer.written == frame.bytes.count else { break }
            peer.frames.removeFirst()
            peer.written = 0
            if requests[frame.id]?.stage == .writing {
                requests[frame.id]?.stage = .sent
                if requests[frame.id]?.continuation == nil, !orphans.contains(frame.id) {
                    forgetOrphan(frame.id)
                }
            }
        }
        if peer.frames.isEmpty {
            peer.writer?.cancel()
            peer.writer = nil
        } else if peer.writer == nil {
            let writer = DispatchSource.makeWriteSource(fileDescriptor: peer.fd, queue: queue)
            writer.setEventHandler { [weak self, weak peer] in
                guard let self, let peer, self.peer === peer else { return }
                self.flush()
            }
            peer.addSource()
            writer.setCancelHandler { peer.sourceDidCancel() }
            peer.writer = writer
            writer.activate()
        }
    }

    private func readReplies() {
        guard let peer else { return }
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = Darwin.read(peer.fd, &chunk, chunk.count)
            if count < 0 && errno == EINTR { continue }
            if count < 0 && errno == EAGAIN { break }
            guard count > 0 else { return closePeer() }
            peer.replyBytes.append(contentsOf: chunk.prefix(count))
            guard handleLines(peer) else { return closePeer(.invalidReply) }
        }
    }

    /// Completes the request each whole line answers. False when the stream is unusable.
    private func handleLines(_ peer: Peer) -> Bool {
        while let newline = peer.replyBytes.firstIndex(of: 0x0a) {
            let line = peer.replyBytes[peer.replyBytes.startIndex..<newline]
            defer { peer.replyBytes.removeSubrange(...newline) }
            guard let reply = try? JSONDecoder().decode(EngineControlReply.self, from: line) else {
                return false
            }
            guard let request = requests[reply.id] else { continue } // late, duplicate or id 0
            if reply.ok {
                finish(reply.id, .success(reply), fromReply: true)
            } else if Self.isAICommand(request.command) {
                finish(reply.id, .failure(EngineControlError.refused(reply.error ?? "operation-failed")),
                       fromReply: true)
            } else if case .capture = request.command, reply.error == "screen-paused" {
                finish(reply.id, .failure(EngineControlError.screenPaused), fromReply: true)
            } else if case .capture = request.command, reply.error == "unsupported" {
                finish(reply.id, .failure(EngineControlError.unsupported), fromReply: true)
            } else if case .railExec = request.command, reply.error == "remoteapp-not-ready" {
                finish(reply.id, .failure(EngineControlError.remoteAppNotReady), fromReply: true)
            } else {
                finish(reply.id, .failure(EngineControlError.rejected), fromReply: true)
            }
        }
        return peer.replyBytes.count < Self.maximumLineLength
    }
}
