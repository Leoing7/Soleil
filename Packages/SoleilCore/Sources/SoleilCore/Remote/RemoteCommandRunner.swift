import Darwin
import Foundation

/// A fixed script for the SSH server. Never put a secret in it: it is visible in
/// the local and remote process lists.
public struct RemoteScript: Equatable, Sendable {
    public enum Shell: Equatable, Sendable { case posix, powershell }

    public let shell: Shell
    public let source: String

    public static func posix(_ source: String) -> RemoteScript { RemoteScript(shell: .posix, source: source) }
    public static func powershell(_ source: String) -> RemoteScript { RemoteScript(shell: .powershell, source: source) }

    /// Windows `cmd.exe` stops at 8191 characters.
    public static let maximumCommandLength = 8000

    /// What ssh asks the server to run.
    /// - POSIX scripts go through `/bin/sh -c '…'`, so the login shell (zsh, bash, fish) does
    ///   not matter. Scripts avoid `\\` and `\'`, which fish would read inside single quotes.
    /// - PowerShell scripts use `-EncodedCommand` (UTF-16LE, Base64), which both default shells
    ///   of Windows OpenSSH (cmd.exe and PowerShell) pass on unchanged.
    public var command: String {
        switch shell {
        case .posix:
            return "/bin/sh -c " + ShellWords.quote(source)
        case .powershell:
            var bytes: [UInt8] = []
            bytes.reserveCapacity(source.utf16.count * 2)
            for unit in source.utf16 {
                bytes.append(UInt8(unit & 0xff))
                bytes.append(UInt8(unit >> 8))
            }
            return "powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "
                + Data(bytes).base64EncodedString()
        }
    }

    /// PowerShell preamble: UTF-8 output without progress records or prompts.
    static let powershellPreamble = """
    $ErrorActionPreference = 'SilentlyContinue'
    $ProgressPreference = 'SilentlyContinue'
    [Console]::OutputEncoding = [Text.Encoding]::UTF8

    """
}

public struct RemoteCommandOutput: Equatable, Sendable {
    public let status: Int32
    public let stdout: Data
    public let stderr: [String]

    public init(status: Int32, stdout: Data, stderr: [String]) {
        self.status = status
        self.stdout = stdout
        self.stderr = stderr
    }

    public var text: String { String(decoding: stdout, as: UTF8.self) }
    public var succeeded: Bool { status == 0 }
}

public enum RemoteCommandError: Error, Equatable, Sendable {
    case launchFailed(String)
    /// ssh itself failed (exit 255): not connected, login refused, or the master is gone.
    case connectionFailed(stderr: [String])
    case timedOut(stderr: [String])
    case outputTooLarge
    case commandTooLong
    case cancelled

    public var message: String {
        switch self {
        case .launchFailed(let reason): return "无法启动 ssh：\(reason)"
        case .connectionFailed(let stderr):
            let last = stderr.last { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            return last.map { "SSH 连接失败：\($0)" } ?? "SSH 连接失败。"
        case .timedOut: return "远程命令在限定时间内没有完成。"
        case .outputTooLarge: return "远程命令的输出超出了上限。"
        case .commandTooLong: return "远程脚本过长。"
        case .cancelled: return "已取消。"
        }
    }
}

/// Runs one ssh command and collects its output. It never asks for anything:
/// askpass is disabled and stdin carries only the given data.
public enum RemoteCommandRunner {
    public static let defaultOutputLimit = 256 * 1024
    static let stderrCapacity = 100

    public static func run(arguments: [String], input: Data? = nil, timeout: Duration,
                           outputLimit: Int = defaultOutputLimit,
                           executableURL: URL = URL(fileURLWithPath: SSHTunnelCommand.executablePath))
        async throws(RemoteCommandError) -> RemoteCommandOutput {
        guard !Task.isCancelled else { throw .cancelled }
        let run = Execution(arguments: arguments, input: input, outputLimit: outputLimit,
                            executableURL: executableURL)
        do {
            try run.start()
        } catch {
            throw .launchFailed(error.localizedDescription)
        }
        let finished = await withTaskCancellationHandler {
            await run.wait(timeout: timeout)
        } onCancel: {
            run.kill(reason: .cancelled)
        }
        switch finished {
        case .exited(let status, let stdout, let stderr):
            if status == 255 { throw .connectionFailed(stderr: stderr) }
            return RemoteCommandOutput(status: status, stdout: stdout, stderr: stderr)
        case .killed(.timeout, let stderr): throw .timedOut(stderr: stderr)
        case .killed(.overflow, _): throw .outputTooLarge
        case .killed(.cancelled, _): throw .cancelled
        }
    }

    /// Runs `script` over an existing ControlMaster.
    public static func run(_ script: RemoteScript, overControlSocket controlPath: String, host: String,
                           input: Data? = nil, timeout: Duration = .seconds(20),
                           outputLimit: Int = defaultOutputLimit)
        async throws(RemoteCommandError) -> RemoteCommandOutput {
        let command = script.command
        guard script.shell == .posix || command.utf8.count <= RemoteScript.maximumCommandLength else {
            throw .commandTooLong
        }
        return try await run(arguments: controlArguments(socket: controlPath, host: host, command: command),
                             input: input, timeout: timeout, outputLimit: outputLimit)
    }

    /// Rides on an existing ControlMaster and cannot open a connection of its own or ask
    /// for anything: if the socket vanished, the failing proxy ends the attempt.
    public static func controlArguments(socket controlPath: String, host: String, command: String) -> [String] {
        [
            "-F", "/dev/null", "-T",
            "-o", "BatchMode=yes", "-o", "ControlMaster=no", "-S", controlPath,
            "-o", "ProxyCommand=/usr/bin/false",
            "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no",
            "-o", "PubkeyAuthentication=no", "-o", "IdentityAgent=none",
            "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
            "--", host, command,
        ]
    }

    // MARK: Background access (no prompt, no ~/.ssh/config)

    /// How a background job (remote load, keep awake) may reach the SSH server.
    public enum BackgroundAccess: Equatable, Sendable {
        /// The running session's tunnel login; it may have been opened with a password.
        case controlSocket(String)
        /// A private key that needs no passphrase.
        case keyFile(String)
    }

    static func isUsablePath(_ path: String) -> Bool {
        path.hasPrefix("/") && !path.containsLineBreak
            && !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
    }

    /// nil when the only way in would need a password or an agent.
    public static func backgroundAccess(for ssh: SSHTunnelOptions, controlPath: String?) -> BackgroundAccess? {
        guard ssh.isConfigured, SSHTunnelOptions.isSafeWord(ssh.trimmedHost), !ssh.trimmedHost.contains("@"),
              ssh.trimmedUsername.isEmpty || SSHTunnelOptions.isSafeWord(ssh.trimmedUsername),
              (1...65535).contains(ssh.port ?? 22) else { return nil }
        if ssh.enabled, let controlPath, isUsablePath(controlPath) { return .controlSocket(controlPath) }
        guard ssh.authentication == .key, ssh.trimmedJumpHosts.isEmpty, isUsablePath(ssh.trimmedIdentityFile) else {
            return nil
        }
        return .keyFile(ssh.trimmedIdentityFile)
    }

    /// Noninteractive arguments that ignore `~/.ssh/config` and accept only known host keys.
    public static func backgroundArguments(for ssh: SSHTunnelOptions, controlPath: String?, command: String,
                                           connectTimeout: Int = 3) -> [String]? {
        guard let access = backgroundAccess(for: ssh, controlPath: controlPath) else { return nil }
        var args = [
            "-F", "/dev/null", "-n", "-T",
            "-o", "BatchMode=yes", "-o", "ConnectTimeout=\(connectTimeout)", "-o", "ConnectionAttempts=1",
            "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
            "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
            "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no",
            "-o", "IgnoreUnknown=UseKeychain", "-o", "UseKeychain=no",
            "-o", "ControlMaster=no",
        ]
        switch access {
        case .controlSocket(let path):
            // OpenSSH may fall back to a new connection if a socket vanishes between checks.
            // A fixed failing proxy prevents that fallback from contacting a host or authenticating.
            args += ["-S", path, "-o", "ProxyCommand=/usr/bin/false", "-o", "PubkeyAuthentication=no",
                     "-o", "IdentityAgent=none"]
        case .keyFile(let key):
            args += ["-o", "ControlPath=none", "-o", "ProxyCommand=none", "-o", "IdentitiesOnly=yes",
                     "-o", "PreferredAuthentications=publickey", "-i", key]
        }
        args += ["-p", String(ssh.port ?? 22)]
        if !ssh.trimmedUsername.isEmpty { args += ["-l", ssh.trimmedUsername] }
        return args + ["--", ssh.trimmedHost, command]
    }

    // MARK: Process

    enum KillReason: Sendable { case timeout, overflow, cancelled }

    enum Finished: Sendable {
        case exited(Int32, Data, [String])
        case killed(KillReason, [String])
    }

    /// One ssh process; output is collected on its pipe handlers.
    final class Execution: @unchecked Sendable {
        private let process = Process()
        private let stdinPipe = Pipe()
        private let stdoutPipe = Pipe()
        private let stderrPipe = Pipe()
        private let input: Data?
        private let outputLimit: Int
        private let lock = NSLock()
        private var stdout = Data()
        private var stderrLines = RingBuffer<String>(capacity: RemoteCommandRunner.stderrCapacity)
        private var accumulator = LineAccumulator()
        private var stdoutClosed = false
        private var stderrClosed = false
        private var status: Int32?
        private var killReason: KillReason?
        private var waiters: [CheckedContinuation<Void, Never>] = []

        init(arguments: [String], input: Data?, outputLimit: Int, executableURL: URL) {
            self.input = input
            self.outputLimit = outputLimit
            process.executableURL = executableURL
            process.arguments = arguments
            var environment = ProcessInfo.processInfo.environment.filter {
                !$0.key.hasPrefix("SSH_ASKPASS") && !$0.key.hasPrefix("DYLD_") && $0.key != "DISPLAY"
            }
            environment["SSH_ASKPASS_REQUIRE"] = "never"
            process.environment = environment
            process.standardInput = input == nil ? FileHandle.nullDevice : stdinPipe
            process.standardOutput = stdoutPipe
            process.standardError = stderrPipe
        }

        func start() throws {
            SDLFreeRDPEngine.ignoreSIGPIPE()
            stdoutPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                guard let self else { return }
                var overflow = false
                self.lock.withLock {
                    if data.isEmpty {
                        handle.readabilityHandler = nil
                        self.stdoutClosed = true
                    } else if self.stdout.count + data.count > self.outputLimit {
                        overflow = true
                    } else {
                        self.stdout.append(data)
                    }
                }
                if overflow { self.kill(reason: .overflow) }
                self.notifyIfDone()
            }
            stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                guard let self else { return }
                self.lock.withLock {
                    if data.isEmpty {
                        handle.readabilityHandler = nil
                        for line in self.accumulator.flush() { self.stderrLines.append(line) }
                        self.stderrClosed = true
                    } else {
                        for line in self.accumulator.append(data) { self.stderrLines.append(line) }
                    }
                }
                self.notifyIfDone()
            }
            process.terminationHandler = { [weak self] process in
                guard let self else { return }
                self.lock.withLock { self.status = process.terminationStatus }
                // A remote child may keep the pipes open; do not wait for them forever.
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { [weak self] in
                    self?.lock.withLock {
                        self?.stdoutClosed = true
                        self?.stderrClosed = true
                    }
                    self?.notifyIfDone()
                }
                self.notifyIfDone()
            }
            try process.run()
            try? stdoutPipe.fileHandleForWriting.close()
            try? stderrPipe.fileHandleForWriting.close()
            if let input {
                let writer = stdinPipe.fileHandleForWriting
                DispatchQueue.global().async {
                    try? writer.write(contentsOf: input)
                    try? writer.close()
                }
            }
        }

        private var isDone: Bool { status != nil && stdoutClosed && stderrClosed }

        private func notifyIfDone() {
            let resumed: [CheckedContinuation<Void, Never>] = lock.withLock {
                guard isDone else { return [] }
                defer { waiters = [] }
                return waiters
            }
            for waiter in resumed { waiter.resume() }
        }

        func kill(reason: KillReason) {
            let shouldKill: Bool = lock.withLock {
                guard status == nil, killReason == nil else { return false }
                killReason = reason
                return true
            }
            guard shouldKill, process.isRunning else { return }
            process.terminate()
            let pid = process.processIdentifier
            DispatchQueue.global().asyncAfter(deadline: .now() + 1) { [weak self] in
                guard let self, self.process.isRunning, self.process.processIdentifier == pid else { return }
                Darwin.kill(pid, SIGKILL)
            }
        }

        func wait(timeout: Duration) async -> Finished {
            let watchdog = Task { [weak self] in
                try? await Task.sleep(for: timeout)
                guard !Task.isCancelled else { return }
                self?.kill(reason: .timeout)
            }
            defer { watchdog.cancel() }
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                let done: Bool = lock.withLock {
                    if isDone { return true }
                    waiters.append(continuation)
                    return false
                }
                if done { continuation.resume() }
            }
            return lock.withLock {
                if let killReason { return .killed(killReason, stderrLines.elements) }
                return .exited(status ?? -1, stdout, stderrLines.elements)
            }
        }
    }
}
