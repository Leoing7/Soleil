import Darwin
import Foundation

public enum SSHControlMasterError: Error, Equatable, Sendable {
    case setupFailed(String)
    /// ssh ended before the login finished; `failure` explains it from ssh's stderr.
    case failed(SSHTunnelFailure)
    case timedOut
    case cancelled
}

/// A login of Soleil's own (`ssh -M -N`), so host info, power and rescue commands
/// share one login instead of asking or authenticating each time. A password goes
/// to ssh only through `AskpassResponder`, and only for this one login.
public final class SSHControlMaster: @unchecked Sendable {
    public let controlPath: String
    /// The `host` argument commands use with this socket.
    public let host: String
    private let process: SSHTunnel

    private init(process: SSHTunnel, controlPath: String, host: String) {
        self.process = process
        self.controlPath = controlPath
        self.host = host
    }

    public var isRunning: Bool { process.isRunning && FileManager.default.fileExists(atPath: controlPath) }
    public var processIdentifier: pid_t { process.processIdentifier }

    /// Called once when the login ends (after `stop()` too).
    public func onExit(_ handler: @escaping @Sendable (Int32) -> Void) { process.onExit(handler) }

    public func stop() { process.stop() }

    /// `ssh -N -T` with a ControlMaster socket and the connection's own auth settings.
    /// - Parameter additionalOptions: test hooks such as `-o UserKnownHostsFile=…`.
    public static func arguments(for options: SSHTunnelOptions, controlPath: String,
                                 additionalOptions: [String] = []) -> [String] {
        ["-N", "-T", "-o", "ControlMaster=yes", "-o", "ControlPath=\(controlPath)", "-o", "ControlPersist=no"]
            + SSHTunnelCommand.commonArguments
            + additionalOptions
            + SSHTunnelCommand.authenticationArguments(for: options)
            + SSHTunnelCommand.targetArguments(for: options)
            + [options.trimmedHost]
    }

    /// Logs in and waits until the control socket accepts clients.
    /// - Parameter password: only for `.password` authentication; answered once through askpass.
    public static func open(options: SSHTunnelOptions, password: String?, timeout: Duration = .seconds(30),
                            additionalOptions: [String] = [],
                            executableURL: URL = URL(fileURLWithPath: SSHTunnelCommand.executablePath))
        async throws(SSHControlMasterError) -> SSHControlMaster {
        let directory: URL
        do {
            directory = try SSHTunnel.makePrivateDirectory()
        } catch {
            throw .setupFailed(error.localizedDescription)
        }
        let socket = directory.appendingPathComponent("cm").path
        let responder: AskpassResponder?
        do {
            responder = try password.map { try AskpassResponder(secret: $0) }
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw .setupFailed(error.localizedDescription)
        }
        defer { responder?.stop() }

        let process = SSHTunnel(arguments: arguments(for: options, controlPath: socket,
                                                     additionalOptions: additionalOptions),
                                environment: responder?.environment ?? [:], localPort: 0, controlPath: socket,
                                privateDirectory: directory, executableURL: executableURL)
        do {
            try process.start()
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw .setupFailed(error.localizedDescription)
        }
        responder?.expect(parent: process.processIdentifier)

        let deadline = ContinuousClock.now + timeout
        while true {
            if let status = process.exitStatus {
                let stderr = await process.finalStderr()
                throw .failed(SSHTunnelFailure.describe(stderr: stderr, exitStatus: status, server: options.summary))
            }
            if Self.acceptsClients(socket) {
                if let status = process.exitStatus {
                    let stderr = await process.finalStderr()
                    throw .failed(SSHTunnelFailure.describe(stderr: stderr, exitStatus: status, server: options.summary))
                }
                return SSHControlMaster(process: process, controlPath: socket, host: options.trimmedHost)
            }
            if Task.isCancelled {
                process.stop()
                throw .cancelled
            }
            if ContinuousClock.now >= deadline {
                process.stop()
                throw .timedOut
            }
            do {
                try await Task.sleep(for: .milliseconds(100))
            } catch {
                process.stop()
                throw .cancelled
            }
        }
    }

    /// Whether a Unix socket at `path` takes a connection (ssh binds it after logging in).
    static func acceptsClients(_ path: String) -> Bool {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { return false }
        withUnsafeMutableBytes(of: &address.sun_path) { buffer in
            for (index, byte) in bytes.enumerated() { buffer[index] = byte }
        }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0
            }
        }
    }

    /// Runs a script over this login.
    public func run(_ script: RemoteScript, input: Data? = nil, timeout: Duration = .seconds(20),
                    outputLimit: Int = RemoteCommandRunner.defaultOutputLimit)
        async throws(RemoteCommandError) -> RemoteCommandOutput {
        try await RemoteCommandRunner.run(script, overControlSocket: controlPath, host: host, input: input,
                                          timeout: timeout, outputLimit: outputLimit)
    }
}
