import Darwin
import Foundation

public enum SSHTunnelWaitError: Error, Equatable, Sendable {
    /// ssh ended before the local port opened.
    case exited(status: Int32, stderr: [String])
    case timedOut(stderr: [String])
    case cancelled
}

/// One `ssh -N -L` process for one session. Call `stop()` when the session ends.
public final class SSHTunnel: @unchecked Sendable {
    public static let stderrCapacity = 200

    public struct StderrLine: Sendable {
        public let time: Date
        public let text: String
    }

    public let localPort: Int
    /// ControlMaster socket of this login, for reusing it (file transfers).
    public let controlPath: String?
    /// Removed once ssh has ended.
    private let privateDirectory: URL?

    private let process = Process()
    private let stderrPipe = Pipe()
    private let lock = NSLock()
    private var lines: RingBuffer<StderrLine>
    private var accumulator = LineAccumulator()
    private var status: Int32?
    private var stderrClosed = false
    private var stopRequested = false
    private var exitHandlers: [@Sendable (Int32) -> Void] = []

    /// - Parameter privateDirectory: deleted when ssh ends (e.g. the one holding `controlPath`).
    public init(arguments: [String], environment: [String: String], localPort: Int, controlPath: String?,
                privateDirectory: URL? = nil,
                executableURL: URL = URL(fileURLWithPath: SSHTunnelCommand.executablePath),
                inheritEnvironment: Bool = true) {
        self.localPort = localPort
        self.controlPath = controlPath
        self.privateDirectory = privateDirectory
        lines = RingBuffer(capacity: Self.stderrCapacity)
        process.executableURL = executableURL
        process.arguments = arguments
        var env = inheritEnvironment
            ? ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("DYLD_") } : [:]
        env.merge(environment) { $1 }
        process.environment = env
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = stderrPipe
    }

    public func start() throws {
        SDLFreeRDPEngine.ignoreSIGPIPE()
        stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let self else { return }
            if data.isEmpty {
                handle.readabilityHandler = nil
                self.lock.withLock {
                    self.record(self.accumulator.flush())
                    self.stderrClosed = true
                }
                return
            }
            self.lock.withLock { self.record(self.accumulator.append(data)) }
        }
        process.terminationHandler = { [weak self] process in
            guard let self else { return }
            if let directory = self.privateDirectory { try? FileManager.default.removeItem(at: directory) }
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
            if let privateDirectory { try? FileManager.default.removeItem(at: privateDirectory) }
            throw error
        }
    }

    /// A new 0700 directory for the ControlMaster socket. `$TMPDIR` keeps the
    /// socket path well under the 104-byte limit (ssh adds a 17-character suffix while binding).
    public static func makePrivateDirectory(base: URL = FileManager.default.temporaryDirectory) throws -> URL {
        var template = Array(base.appendingPathComponent("soleil-ssh-XXXXXX").path.utf8CString)
        guard let created = mkdtemp(&template) else {
            throw AskpassError.setupFailed(String(cString: strerror(errno)))
        }
        return URL(fileURLWithPath: String(cString: created), isDirectory: true)
    }

    public var processIdentifier: pid_t { process.processIdentifier }

    public var isRunning: Bool { lock.withLock { status == nil } && process.isRunning }

    public var hasOwnedControlSocket: Bool {
        guard let controlPath, let privateDirectory,
              URL(fileURLWithPath: controlPath).deletingLastPathComponent().standardizedFileURL.path
                == privateDirectory.standardizedFileURL.path else { return false }
        var directory = stat()
        var socket = stat()
        return lstat(privateDirectory.path, &directory) == 0 && directory.st_uid == geteuid()
            && directory.st_mode & S_IFMT == S_IFDIR && directory.st_mode & 0o077 == 0
            && lstat(controlPath, &socket) == 0 && socket.st_uid == geteuid()
            && socket.st_mode & S_IFMT == S_IFSOCK
    }

    /// ssh's exit status once it ended.
    public var exitStatus: Int32? { lock.withLock { status } }

    /// Whether `stop()` was called (an exit after that is not a failure).
    public var wasStopped: Bool { lock.withLock { stopRequested } }

    public var stderrTail: [String] { timedStderrTail.map(\.text) }

    public var timedStderrTail: [StderrLine] { lock.withLock { lines.elements } }

    /// Called while the stderr state is locked.
    private func record(_ messages: [String]) {
        let time = Date()
        for message in messages { lines.append(StderrLine(time: time, text: message)) }
    }

    /// The process exit can arrive before its last diagnostic is read from stderr.
    public func finalStderr() async -> [String] {
        let deadline = ContinuousClock.now + .seconds(1)
        while !lock.withLock({ stderrClosed }), ContinuousClock.now < deadline {
            do { try await Task.sleep(for: .milliseconds(20)) } catch { break }
        }
        return stderrTail
    }

    /// Called once, on any thread, when ssh ends (also after `stop()`).
    public func onExit(_ handler: @escaping @Sendable (Int32) -> Void) {
        let ended: Int32? = lock.withLock {
            if let status { return status }
            exitHandlers.append(handler)
            return nil
        }
        if let ended { handler(ended) }
    }

    /// Waits until the local end accepts connections, i.e. ssh logged in and set up the forward.
    public func waitUntilReady(timeout: Duration = .seconds(45)) async throws(SSHTunnelWaitError) {
        let deadline = ContinuousClock.now + timeout
        while true {
            if let status = exitStatus { throw .exited(status: status, stderr: await finalStderr()) }
            if wasStopped { throw .cancelled }
            if Self.canConnect(port: localPort) {
                // ssh may still have died between the two checks.
                if let status = exitStatus { throw .exited(status: status, stderr: await finalStderr()) }
                return
            }
            if ContinuousClock.now >= deadline { throw .timedOut(stderr: stderrTail) }
            do {
                try await Task.sleep(for: .milliseconds(150))
            } catch {
                throw .cancelled
            }
        }
    }

    /// SIGTERM, then SIGKILL if ssh is still there after two seconds.
    public func stop() {
        let alreadyStopped: Bool = lock.withLock {
            defer { stopRequested = true }
            return stopRequested
        }
        guard !alreadyStopped, process.isRunning else { return }
        let pid = process.processIdentifier
        let identity = EngineChildIdentity(pid: pid)
        process.terminate()
        // The pool removes ownership immediately; keep the process record until cleanup completes.
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { [self] in
            guard let identity, isRunning, process.processIdentifier == pid,
                  identity == EngineChildIdentity(pid: pid) else { return }
            kill(pid, SIGKILL)
        }
    }

    /// A plain TCP connect to 127.0.0.1:port (loopback answers at once).
    static func canConnect(port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(UInt16(port).bigEndian)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return result == 0
    }

    /// Whether nothing listens on 127.0.0.1:port right now.
    public static func isPortFree(_ port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(UInt16(port).bigEndian)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return result == 0
    }

    /// The connection's preferred port if free, else the next free one after it.
    public static func choosePort(for profileID: UUID, isFree: (Int) -> Bool = SSHTunnel.isPortFree) -> Int? {
        let preferred = SSHTunnelCommand.preferredLocalPort(for: profileID)
        for offset in 0..<50 {
            let port = 40000 + (preferred - 40000 + offset) % 10000
            if isFree(port) { return port }
        }
        return nil
    }
}
