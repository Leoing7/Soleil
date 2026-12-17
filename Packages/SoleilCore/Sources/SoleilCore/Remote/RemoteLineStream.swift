import Foundation

/// One long-running remote script over an existing ControlMaster (`MacWindows.trackScript`),
/// its stdout handed out line by line. Like `RemoteCommandRunner` it never asks for anything.
/// Ending the local ssh closes the channel; the script notices on its next write.
public final class RemoteLineStream: @unchecked Sendable {
    public enum End: Equatable, Sendable {
        case exited(Int32)
        /// ssh could not use the connection (exit 255).
        case connectionFailed(stderr: [String])
        case stopped
        case lineTooLong
    }

    public static let maximumLine = 1 << 20

    public let lines: AsyncStream<String>
    private let continuation: AsyncStream<String>.Continuation
    private let process = Process()
    private let stdoutPipe = Pipe()
    private let stderrPipe = Pipe()
    private let lock = NSLock()
    private var pending = Data()
    private var stderrLines = RingBuffer<String>(capacity: 20)
    private var stderrRest = Data()
    private var stopReason: End?
    private var exitStatus: Int32?
    private var stdoutClosed = false
    private var ended: End?
    private var endHandlers: [@Sendable (End) -> Void] = []

    /// Starts `script` over the ControlMaster at `controlPath`.
    public init(_ script: RemoteScript, overControlSocket controlPath: String, host: String,
                executableURL: URL = URL(fileURLWithPath: SSHTunnelCommand.executablePath)) throws {
        (lines, continuation) = AsyncStream.makeStream(of: String.self, bufferingPolicy: .bufferingNewest(64))
        process.executableURL = executableURL
        process.arguments = RemoteCommandRunner.controlArguments(socket: controlPath, host: host,
                                                                 command: script.command)
        var environment = ProcessInfo.processInfo.environment.filter {
            !$0.key.hasPrefix("SSH_ASKPASS") && !$0.key.hasPrefix("DYLD_") && $0.key != "DISPLAY"
        }
        environment["SSH_ASKPASS_REQUIRE"] = "never"
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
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
            self.received(data)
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

    private func received(_ data: Data) {
        var ready: [String] = []
        var tooLong = false
        lock.withLock {
            pending.append(data)
            while let newline = pending.firstIndex(of: 0x0A) {
                ready.append(String(decoding: pending[pending.startIndex..<newline], as: UTF8.self))
                pending.removeSubrange(pending.startIndex...newline)
            }
            if pending.count > Self.maximumLine {
                pending.removeAll()
                tooLong = true
                if stopReason == nil { stopReason = .lineTooLong }
            }
        }
        for line in ready { continuation.yield(line) }
        if tooLong, process.isRunning { process.terminate() }
    }

    /// After the exit and the last line, so no line is lost.
    private func finishIfDone() {
        let done: (End, [@Sendable (End) -> Void])? = lock.withLock {
            guard ended == nil, stdoutClosed, let status = exitStatus else { return nil }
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
