import Darwin
import Foundation

public enum SFTPConnectError: Error, Equatable, Sendable {
    case launchFailed(String)
    /// ssh ended before SFTP started (login refused, host unreachable, …).
    case exited(status: Int32, stderr: [String])
    case timedOut(stderr: [String])
    /// ssh is running but the other end does not speak SFTP.
    case handshakeFailed(SFTPError, stderr: [String])
    case cancelled
}

/// One `ssh -s <host> sftp` process and the SFTP client on its stdin/stdout.
public final class SFTPConnection: @unchecked Sendable {
    public static let stderrCapacity = 200

    public let client: SFTPClient

    private let process = Process()
    private let stdinPipe = Pipe()
    private let stdoutPipe = Pipe()
    private let stderrPipe = Pipe()
    private let lock = NSLock()
    private var lines = RingBuffer<String>(capacity: SFTPConnection.stderrCapacity)
    private var accumulator = LineAccumulator()
    private var status: Int32?
    private var stderrClosed = false
    private var timedOut = false
    private var closeRequested = false
    private var exitHandlers: [@Sendable (Int32) -> Void] = []

    public init(arguments: [String], environment: [String: String] = [:],
                executableURL: URL = URL(fileURLWithPath: SSHTunnelCommand.executablePath)) {
        process.executableURL = executableURL
        process.arguments = arguments
        var env = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("DYLD_") }
        env.merge(environment) { $1 }
        process.environment = env
        process.standardInput = stdinPipe
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe
        client = SFTPClient(input: stdinPipe.fileHandleForWriting, output: stdoutPipe.fileHandleForReading)
    }

    public var processIdentifier: pid_t { process.processIdentifier }
    public var isRunning: Bool { lock.withLock { status == nil } && process.isRunning }
    public var exitStatus: Int32? { lock.withLock { status } }
    public var stderrTail: [String] { lock.withLock { lines.elements } }
    /// Whether `close()` was called (an exit after that is not a failure).
    public var wasClosed: Bool { lock.withLock { closeRequested } }

    /// Called once, on any thread, when ssh ends.
    public func onExit(_ handler: @escaping @Sendable (Int32) -> Void) {
        let ended: Int32? = lock.withLock {
            if let status { return status }
            exitHandlers.append(handler)
            return nil
        }
        if let ended { handler(ended) }
    }

    /// Starts ssh and waits until the server answered SFTP's INIT.
    /// - Parameter onLaunch: gets ssh's pid right after the start (for `AskpassResponder.expect`).
    public func open(timeout: Duration = .seconds(45),
                     onLaunch: @Sendable (pid_t) -> Void = { _ in }) async throws(SFTPConnectError) {
        SDLFreeRDPEngine.ignoreSIGPIPE()
        stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let self else { return }
            self.lock.withLock {
                if data.isEmpty {
                    handle.readabilityHandler = nil
                    for line in self.accumulator.flush() { self.lines.append(line) }
                    self.stderrClosed = true
                } else {
                    for line in self.accumulator.append(data) { self.lines.append(line) }
                }
            }
        }
        process.terminationHandler = { [weak self] process in
            guard let self else { return }
            let handlers: [@Sendable (Int32) -> Void] = self.lock.withLock {
                self.status = process.terminationStatus
                defer { self.exitHandlers = [] }
                return self.exitHandlers
            }
            for handler in handlers { handler(process.terminationStatus) }
        }
        do {
            try process.run()
        } catch {
            throw .launchFailed(error.localizedDescription)
        }
        onLaunch(process.processIdentifier)

        let watchdog = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled, let self else { return }
            self.lock.withLock { self.timedOut = true }
            self.terminate()
            // A child of ssh may keep stdout open; do not wait for it.
            self.client.abort()
        }
        defer { watchdog.cancel() }

        do {
            try await withTaskCancellationHandler {
                try await client.start()
            } onCancel: {
                self.terminate()
                self.client.abort()
            }
        } catch {
            if Task.isCancelled { throw .cancelled }
            // stdout closed: give ssh a moment to report its status and last lines.
            await waitForExit(upTo: .seconds(2))
            let (status, timedOut) = lock.withLock { (self.status, self.timedOut) }
            if timedOut { throw .timedOut(stderr: stderrTail) }
            if let status { throw .exited(status: status, stderr: stderrTail) }
            terminate()
            throw .handshakeFailed(error as? SFTPError ?? .connectionClosed, stderr: stderrTail)
        }
    }

    /// Ends the SFTP session (closing stdin), then the process if it lingers.
    public func close() {
        let already: Bool = lock.withLock {
            defer { closeRequested = true }
            return closeRequested
        }
        guard !already else { return }
        client.shutdown()
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.5) { [weak self] in
            self?.terminate()
        }
    }

    /// SIGTERM, then SIGKILL after two seconds.
    private func terminate() {
        guard process.isRunning else { return }
        process.terminate()
        let pid = process.processIdentifier
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self, self.isRunning, self.process.processIdentifier == pid else { return }
            kill(pid, SIGKILL)
        }
    }

    private func waitForExit(upTo limit: Duration) async {
        let deadline = ContinuousClock.now + limit
        while ContinuousClock.now < deadline {
            if lock.withLock({ status != nil && stderrClosed }) { return }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }
}

extension SSHTunnelCommand {
    /// `ssh … -s <host> sftp`. With `controlPath` it rides on the session
    /// tunnel's login (ControlMaster) and never asks for a password; without,
    /// it logs in by itself like the tunnel does.
    public static func sftpArguments(for options: SSHTunnelOptions, reusing controlPath: String? = nil) -> [String] {
        var args = commonArguments
        if let controlPath {
            args += ["-o", "ControlMaster=no", "-o", "ControlPath=\(controlPath)", "-o", "BatchMode=yes"]
        } else {
            // Reuse a master from ~/.ssh/config if there is one, never start one.
            args += ["-o", "ControlMaster=no"]
            args += authenticationArguments(for: options)
        }
        args += targetArguments(for: options)
        args += ["-s", options.trimmedHost, "sftp"]
        return args
    }
}

/// Why an SFTP connection could not be opened, for the file browser.
extension SFTPConnectError {
    public func failure(server: String) -> SSHTunnelFailure {
        switch self {
        case .launchFailed(let reason):
            return SSHTunnelFailure(title: "无法启动 ssh", detail: reason)
        case let .exited(status, stderr):
            var failure = SSHTunnelFailure.describe(stderr: stderr, exitStatus: status, server: server)
            if failure.title == SSHTunnelFailure.genericTitle {
                failure.title = "SFTP 连接没有建立"
                if stderr.contains(where: { $0.localizedCaseInsensitiveContains("subsystem request failed") }) {
                    failure.detail = "\(server) 没有开启 SFTP 子系统（sshd_config 里的 Subsystem sftp）。"
                }
            }
            return failure
        case .timedOut:
            return SSHTunnelFailure(title: "连接 SSH 服务器超时", detail: "在限定时间内没有连上 \(server)，请检查网络和地址。")
        case let .handshakeFailed(error, _):
            return SSHTunnelFailure(title: "SFTP 连接没有建立", detail: error.localizedDescription)
        case .cancelled:
            return SSHTunnelFailure(title: "已取消", detail: "")
        }
    }
}
