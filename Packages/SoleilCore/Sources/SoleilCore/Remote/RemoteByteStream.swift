import Foundation

/// One long-running remote script over an existing ControlMaster with binary stdout (handed
/// out as it arrives, nothing dropped) and a writable stdin. Used for the Mac program picture
/// stream. Like `RemoteCommandRunner` it never asks for anything; stopping it ends the local ssh,
/// which closes the remote script's stdin.
public final class RemoteByteStream: @unchecked Sendable {
    public typealias End = RemoteLineStream.End

    public let chunks: AsyncStream<Data>
    private let continuation: AsyncStream<Data>.Continuation
    private let process = Process()
    private let stdinPipe = Pipe()
    private let stdoutPipe = Pipe()
    private let stderrPipe = Pipe()
    private let writeQueue = DispatchQueue(label: "io.github.leoing7.soleil.byte-stream.stdin")
    private let lock = NSLock()
    private var stderrLines = RingBuffer<String>(capacity: 20)
    private var stderrRest = Data()
    private var stopReason: End?
    private var exitStatus: Int32?
    private var stdoutClosed = false
    private var stdinClosed = false
    private var ended: End?
    private var endHandlers: [@Sendable (End) -> Void] = []

    public convenience init(_ script: RemoteScript, overControlSocket controlPath: String, host: String,
                            executableURL: URL = URL(fileURLWithPath: SSHTunnelCommand.executablePath)) throws {
        try self.init(executableURL: executableURL,
                      arguments: RemoteCommandRunner.controlArguments(socket: controlPath, host: host,
                                                                      command: script.command))
    }

    /// Any local program with the same handling (tests run the agent itself this way).
    public init(executableURL: URL, arguments: [String]) throws {
        (chunks, continuation) = AsyncStream.makeStream(of: Data.self, bufferingPolicy: .unbounded)
        process.executableURL = executableURL
        process.arguments = arguments
        var environment = ProcessInfo.processInfo.environment.filter {
            !$0.key.hasPrefix("SSH_ASKPASS") && !$0.key.hasPrefix("DYLD_") && $0.key != "DISPLAY"
        }
        environment["SSH_ASKPASS_REQUIRE"] = "never"
        process.environment = environment
        process.standardInput = stdinPipe
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe
        SDLFreeRDPEngine.ignoreSIGPIPE()
        stdoutPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let self else { return }
            if data.isEmpty {
                handle.readabilityHandler = nil
                self.lock.withLock { self.stdoutClosed = true }
                self.finishIfDone()
                return
            }
            self.continuation.yield(data)
        }
        stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let self else { return }
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            self.lock.withLock {
                self.stderrRest.append(data)
                while let newline = self.stderrRest.firstIndex(of: 0x0A) {
                    let line = String(decoding: self.stderrRest[self.stderrRest.startIndex..<newline], as: UTF8.self)
                    self.stderrRest.removeSubrange(self.stderrRest.startIndex...newline)
                    self.stderrLines.append(line)
                }
                if self.stderrRest.count > 4096 { self.stderrRest.removeAll() }
            }
        }
        process.terminationHandler = { [weak self] process in
            guard let self else { return }
            self.lock.withLock { self.exitStatus = process.terminationStatus }
            self.finishIfDone()
        }
        try process.run()
    }

    deinit {
        if process.isRunning { process.terminate() }
    }

    public var isRunning: Bool { process.isRunning }

    /// Queued in order; dropped once the stream ended.
    public func send(_ data: Data) {
        writeQueue.async { [self] in
            guard !lock.withLock({ stdinClosed }) else { return }
            do {
                try stdinPipe.fileHandleForWriting.write(contentsOf: data)
            } catch {
                lock.withLock { stdinClosed = true }
            }
        }
    }

    /// Called once, on any thread; at once when it already ended.
    public func onEnd(_ handler: @escaping @Sendable (End) -> Void) {
        let done: End? = lock.withLock {
            if let ended { return ended }
            endHandlers.append(handler)
            return nil
        }
        if let done { handler(done) }
    }

    public func stop() {
        lock.withLock { if stopReason == nil { stopReason = .stopped } }
        if process.isRunning { process.terminate() }
    }

    private func finishIfDone() {
        let done: (End, [@Sendable (End) -> Void])? = lock.withLock {
            guard ended == nil, stdoutClosed, let status = exitStatus else { return nil }
            stdinClosed = true
            let end: End
            if let stopReason {
                end = stopReason
            } else if status == 255 {
                end = .connectionFailed(stderr: stderrLines.elements)
            } else {
                end = .exited(status)
            }
            ended = end
            let handlers = endHandlers
            endHandlers = []
            return (end, handlers)
        }
        guard let (end, handlers) = done else { return }
        continuation.finish()
        for handler in handlers { handler(end) }
    }
}
