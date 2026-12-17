import Darwin
import Foundation

/// Runs the FreeRDP SDL3 client as a child process (one process per session).
///
/// - The real command line is only `/args-from:stdin`; all arguments, including the
///   password, go through stdin, one per line, and the pipe is closed right away.
/// - stdout and stderr are drained continuously, so a chatty engine can never block
///   on a full pipe (which would freeze the remote desktop).
public struct SDLFreeRDPEngine: RDPSessionEngine {
    public static let logTailCapacity = 500
    public static let eventProtocolEnvironment = ["SOLEIL_EVENT_PROTOCOL": "1"]

    public let executableURL: URL
    public var environmentOverrides: [String: String]

    public init(executableURL: URL, environmentOverrides: [String: String] = [:]) {
        self.executableURL = executableURL
        self.environmentOverrides = environmentOverrides
    }

    public func start(_ request: SessionLaunchRequest) throws -> any RDPSession {
        Self.ignoreSIGPIPE()
        let session = SDLFreeRDPSession(logFileURL: request.logFileURL, tailCapacity: Self.logTailCapacity,
                                       arguments: request.arguments)
        try session.launch(executableURL: executableURL, arguments: request.arguments,
                           environment: environment(), logHeader: request.logHeader)
        return session
    }

    func environment() -> [String: String] {
        var env = Self.inheritedEnvironment(ProcessInfo.processInfo.environment)
        env.merge(Self.eventProtocolEnvironment) { $1 }
        env.merge(environmentOverrides) { $1 }
        return env
    }

    /// What the engine keeps from Soleil's own environment. FreeRDP sends the connection through an HTTP
    /// proxy named in `http_proxy` / `https_proxy`; Soleil started from a shell that sets them (Clash and
    /// the like do) would put every session behind that proxy, so they are dropped.
    static func inheritedEnvironment(_ environment: [String: String]) -> [String: String] {
        let proxies: Set<String> = ["http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy"]
        return environment.filter { !$0.key.hasPrefix("DYLD_") && !proxies.contains($0.key.lowercased()) }
    }

    /// Writing the arguments to an engine that already died must not kill Soleil.
    private static let sigpipeIgnored: Bool = {
        signal(SIGPIPE, SIG_IGN)
        return true
    }()

    static func ignoreSIGPIPE() {
        _ = sigpipeIgnored
    }
}

final class SDLFreeRDPSession: RDPSession, @unchecked Sendable {
    let events: AsyncStream<SessionEvent>
    private let continuation: AsyncStream<SessionEvent>.Continuation
    let diagnosticLogs: AsyncStream<MetricsEvent>
    private let diagnosticContinuation: AsyncStream<MetricsEvent>.Continuation

    private let process = Process()
    private let stdinPipe = Pipe()
    private let stdoutPipe = Pipe()
    private let stderrPipe = Pipe()
    private let logFileURL: URL?
    private let logRedactor: EngineLogRedactor

    // Everything below is guarded by `lock`.
    private let lock = NSLock()
    private var logHandle: FileHandle?
    private var tail: RingBuffer<String>
    private var diagnosticRateLimiter = MetricsEventRateLimiter()
    private var stdoutLines = LineAccumulator(discardOversizedLines: true)
    private var stderrLines = LineAccumulator(discardOversizedLines: true)
    private var stdoutClosed = false
    private var stderrClosed = false
    private var termination: (status: Int32, reason: Process.TerminationReason)?
    private var exitEvent: (code: Int, tag: String?, message: String?)?
    private var sawEvents = false
    private var didConnect = false
    private var userRequestedTermination = false
    private var finished = false
    private var pid: Int32 = 0
    private var child: EngineChildIdentity?

    /// How long to wait for the pipes to close after the process exited.
    static let drainGracePeriod: TimeInterval = 2

    init(logFileURL: URL?, tailCapacity: Int, arguments: [String]) {
        self.logFileURL = logFileURL
        logRedactor = EngineLogRedactor(arguments: arguments)
        tail = RingBuffer(capacity: tailCapacity)
        (events, continuation) = AsyncStream.makeStream(of: SessionEvent.self, bufferingPolicy: .unbounded)
        (diagnosticLogs, diagnosticContinuation) = AsyncStream.makeStream(
            of: MetricsEvent.self, bufferingPolicy: .bufferingNewest(64))
    }

    var processIdentifier: Int32 {
        lock.withLock { pid }
    }

    func launch(executableURL: URL, arguments: [String], environment: [String: String], logHeader: String) throws {
        var payload = try FreeRDPArgBuilder.stdinPayload(arguments)
        defer { payload.resetBytes(in: 0..<payload.count) }

        openLog(executable: executableURL, header: logHeader)

        process.executableURL = executableURL
        process.arguments = [FreeRDPArgBuilder.argsFromStdin]
        process.environment = environment
        process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        process.standardInput = stdinPipe
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe

        // Strong captures keep the session alive until it finishes; `finish` clears them.
        stdoutPipe.fileHandleForReading.readabilityHandler = { handle in
            self.consume(handle.availableData, fromStdout: true)
        }
        stderrPipe.fileHandleForReading.readabilityHandler = { handle in
            self.consume(handle.availableData, fromStdout: false)
        }
        process.terminationHandler = { process in
            self.processTerminated(status: process.terminationStatus, reason: process.terminationReason)
        }

        do {
            try process.run()
        } catch {
            stdoutPipe.fileHandleForReading.readabilityHandler = nil
            stderrPipe.fileHandleForReading.readabilityHandler = nil
            process.terminationHandler = nil
            lock.withLock {
                writeLog("[Soleil] 无法启动引擎：\(error.localizedDescription)")
                closeLog()
                finished = true
            }
            diagnosticContinuation.finish()
            continuation.finish()
            throw error
        }

        lock.withLock {
            pid = process.processIdentifier
            child = EngineChildIdentity(pid: pid)
            continuation.yield(.launched(pid: pid))
        }

        let writer = stdinPipe.fileHandleForWriting
        do {
            try writer.write(contentsOf: payload)
        } catch {
            lock.withLock { writeLog("[Soleil] 向引擎写入参数失败：\(error.localizedDescription)") }
        }
        try? writer.close()
    }

    func terminate() {
        guard process.isRunning else { return }
        let running = lock.withLock {
            guard !finished, termination == nil else { return false }
            userRequestedTermination = true
            return true
        }
        if running { process.terminate() }
    }

    func forceTerminate() {
        guard process.isRunning else { return }
        lock.withLock {
            guard !finished, termination == nil, let child, child == EngineChildIdentity(pid: pid) else { return }
            if kill(pid, SIGKILL) == 0 {
                userRequestedTermination = true
            }
        }
    }

    func logTail() -> [String] {
        lock.withLock { tail.elements }
    }

    func appendNote(_ message: String) {
        lock.withLock {
            guard !finished else { return }
            let line = logRedactor.redact("[Soleil] \(message)")
            writeSanitizedLog(line)
            tail.append(line)
        }
    }

    // MARK: - Output handling

    private func consume(_ data: Data, fromStdout: Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return }
        if data.isEmpty {
            if fromStdout {
                handle(stdoutLines.flush())
                stdoutClosed = true
                stdoutPipe.fileHandleForReading.readabilityHandler = nil
            } else {
                handle(stderrLines.flush())
                stderrClosed = true
                stderrPipe.fileHandleForReading.readabilityHandler = nil
            }
        } else {
            handle(fromStdout ? stdoutLines.append(data) : stderrLines.append(data))
        }
        finishIfReady(force: false)
    }

    /// Called with `lock` held. Events are yielded under the lock to keep their order.
    private func handle(_ lines: [String]) {
        for line in lines {
            guard FreeRDPEventParser.isEventLine(line) else {
                let sanitized = logRedactor.redact(line)
                writeSanitizedLog(sanitized)
                tail.append(sanitized)
                if let diagnostic = EngineDiagnosticEvent.parse(line), diagnosticRateLimiter.allows(diagnostic) {
                    diagnosticContinuation.yield(diagnostic)
                }
                continue
            }
            guard let event = FreeRDPEventParser.parse(line) else { continue }
            if !event.isLiveOnly {
                writeSanitizedLog(logRedactor.redactEventLine(line))
            }
            sawEvents = true
            switch event {
            case let .exit(code, tag, message):
                exitEvent = (code, tag.map(logRedactor.redact), message.map(logRedactor.redact))
            case .connected:
                didConnect = true
                continuation.yield(.engine(event))
            case .connecting, .reconnecting, .reconnected, .stats, .autodetect, .drop, .hotkey, .disconnected,
                 .keyboardMode, .inputSource, .systemShortcuts, .connectionPhase, .remoteAppFailed, .cropFocus,
                 .railWindow, .railWindowClosed, .railWindowIcon, .railLaunchSent, .clipTransfer, .aiUserInput:
                continuation.yield(.engine(event))
            }
        }
    }

    private func processTerminated(status: Int32, reason: Process.TerminationReason) {
        lock.lock()
        defer { lock.unlock() }
        termination = (status, reason)
        finishIfReady(force: false)
        guard !finished else { return }
        // A grandchild could keep the pipes open; do not wait for it forever.
        DispatchQueue.global().asyncAfter(deadline: .now() + Self.drainGracePeriod) {
            self.lock.lock()
            defer { self.lock.unlock() }
            self.finishIfReady(force: true)
        }
    }

    /// Called with `lock` held.
    private func finishIfReady(force: Bool) {
        guard !finished, let termination else { return }
        guard force || (stdoutClosed && stderrClosed) else { return }
        finished = true

        if force {
            handle(stdoutLines.flush())
            handle(stderrLines.flush())
        }
        stdoutPipe.fileHandleForReading.readabilityHandler = nil
        stderrPipe.fileHandleForReading.readabilityHandler = nil
        process.terminationHandler = nil

        let bySignal = termination.reason == .uncaughtSignal
        var code = Int(termination.status)
        var tag: String?
        var message: String?
        if !bySignal, let exitEvent {
            code = exitEvent.code
            tag = exitEvent.tag
            message = exitEvent.message
        }
        if tag == nil, !bySignal {
            tag = ExitCodeCatalog.tag(for: code).map(logRedactor.redact)
        }

        writeLog("[Soleil] 引擎结束：\(bySignal ? "信号" : "退出码") \(code)\(tag.map { " \($0)" } ?? "")")
        closeLog()

        let outcome = SessionOutcome(
            code: code, tag: tag, message: message,
            terminatedBySignal: bySignal, terminatedByUser: userRequestedTermination,
            sawEvents: sawEvents, didConnect: didConnect,
            logTail: tail.elements, logFileURL: logFileURL)
        diagnosticContinuation.finish()
        continuation.yield(.finished(outcome))
        continuation.finish()
    }

    // MARK: - Log file

    private func openLog(executable: URL, header: String) {
        guard let url = logFileURL else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard FileManager.default.createFile(atPath: url.path, contents: nil,
                                             attributes: [.posixPermissions: 0o600]) else { return }
        logHandle = try? FileHandle(forWritingTo: url)
        writeLog("[Soleil] \(ISO8601DateFormatter().string(from: Date())) 引擎：\(executable.path)")
        writeLog("[Soleil] 等效命令（密码已隐藏）：\(header)")
    }

    private func writeLog(_ line: String) {
        writeSanitizedLog(logRedactor.redact(line))
    }

    private func writeSanitizedLog(_ line: String) {
        guard let logHandle else { return }
        try? logHandle.write(contentsOf: Data((line + "\n").utf8))
    }

    private func closeLog() {
        try? logHandle?.close()
        logHandle = nil
    }
}

struct EngineChildIdentity: Equatable {
    let startSeconds: UInt64
    let startMicroseconds: UInt64

    init?(pid: Int32) {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard pid > 0, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
              info.pbi_ppid == UInt32(getpid()), info.pbi_status != UInt32(SZOMB) else { return nil }
        startSeconds = info.pbi_start_tvsec
        startMicroseconds = info.pbi_start_tvusec
    }
}

private struct EngineLogRedactor {
    private let patterns: [String]
    private let marker: String

    init(arguments: [String]) {
        let secrets = arguments.compactMap { argument -> String? in
            let fields = argument.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
            guard fields.count == 2, ["/p", "/password"].contains(fields[0].lowercased()),
                  !fields[1].isEmpty else { return nil }
            return String(fields[1])
        }
        let encoder = JSONEncoder()
        var variants = Set(secrets)
        for secret in secrets {
            // The preview header uses the same shell quoting as ShellWords.quote.
            variants.insert(secret.replacingOccurrences(of: "'", with: "'\\''"))
            for options: JSONEncoder.OutputFormatting in [[], .withoutEscapingSlashes] {
                encoder.outputFormatting = options
                if let encoded = try? encoder.encode(secret) {
                    let json = String(decoding: encoded, as: UTF8.self)
                    variants.insert(String(json.dropFirst().dropLast()))
                }
            }
        }
        patterns = variants.filter { !$0.isEmpty }.sorted { ($0.utf8.count, $0) > ($1.utf8.count, $1) }
        marker = [FreeRDPArgBuilder.redactedPassword, "‹已隐藏›", "[REDACTED]", "⬛"].first { value in
            !variants.contains { !$0.isEmpty && value.contains($0) }
        } ?? ""
    }

    func redact(_ value: String) -> String {
        patterns.reduce(value) { text, password in text.replacingOccurrences(of: password, with: marker) }
    }

    func redactEventLine(_ line: String) -> String {
        guard !patterns.isEmpty else { return line }
        let prefix = FreeRDPEventParser.prefix
        let data = Data(line.dropFirst(prefix.count).utf8)
        guard let object = try? JSONSerialization.jsonObject(with: data) else {
            return redact("[Soleil] 已省略无法解析的引擎事件")
        }
        var changed = false
        let safe = redactJSON(object, changed: &changed)
        guard changed else { return redact(line) }
        guard let serialized = try? JSONSerialization.data(withJSONObject: safe, options: [.sortedKeys]) else {
            return redact("[Soleil] 已省略无法序列化的引擎事件")
        }
        return redact(prefix + " " + String(decoding: serialized, as: UTF8.self))
    }

    private func redactJSON(_ object: Any, changed: inout Bool) -> Any {
        switch object {
        case let value as String:
            let safe = redact(value)
            changed = changed || safe != value
            return safe
        case let items as [Any]:
            return items.map { redactJSON($0, changed: &changed) }
        case let fields as [String: Any]:
            return fields.reduce(into: [String: Any]()) { safe, field in
                let key = redact(field.key)
                changed = changed || key != field.key
                safe[key] = redactJSON(field.value, changed: &changed)
            }
        default:
            return object
        }
    }
}
