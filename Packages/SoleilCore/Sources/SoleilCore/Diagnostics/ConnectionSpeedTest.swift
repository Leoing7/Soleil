import Darwin
import Foundation

public enum SpeedTestBandwidthAvailability: Equatable, Sendable {
    case measured, serverAutoDetect, noSSH, differentRoute, requiresSSHSession, requiresSSHPassword, unavailable

    public var detail: String? {
        switch self {
        case .measured: nil
        case .serverAutoDetect: "带宽来自同一路线上的 RDP 服务端连接检测。"
        case .noSSH: "配置同一路线的 SSH 服务器后可测量带宽。"
        case .differentRoute: "SSH 服务器地址与直连路线不同，无法用它代表当前路线的带宽。"
        case .requiresSSHSession: "此路线需要复用已建立的 SSH 会话才能测速。"
        case .requiresSSHPassword: "可提供本次测速所需的 SSH 密码。"
        case .unavailable: "未能在限时内完成 SSH 带宽测量。请检查 SSH 登录和远端系统支持。"
        }
    }
}

/// One password for a single selected SSH target. The speed test never persists it.
public struct SpeedTestSSHCredential: Sendable {
    private struct Target: Equatable, Sendable {
        let profileID: UUID
        let host: String
        let port: Int
        let username: String

        init?(_ profile: ConnectionProfile) {
            let ssh = profile.tunnel
            guard ssh.authentication == .password, ssh.trimmedJumpHosts.isEmpty,
                  let host = DiagnosticEndpoint.normalizedHost(ssh.host), (1...65535).contains(ssh.port ?? 22)
            else { return nil }
            let user = ssh.trimmedUsername.isEmpty ? NSUserName() : ssh.trimmedUsername
            guard SSHTunnelOptions.isSafeWord(user) else { return nil }
            profileID = profile.id
            self.host = host.lowercased()
            port = ssh.port ?? 22
            username = user
        }
    }

    private let target: Target
    fileprivate let password: String
    fileprivate var loginUser: String { target.username }

    public init?(password: String, for profile: ConnectionProfile) {
        guard !password.isEmpty, !password.containsLineBreak, !password.utf8.contains(0),
              let target = Target(profile) else { return nil }
        self.target = target
        self.password = password
    }

    public func matches(_ profile: ConnectionProfile) -> Bool { target == Target(profile) }

    public static func loginTarget(for profile: ConnectionProfile) -> String? {
        Target(profile).map { "\($0.username)@\(ConnectionProfile.bracketedHost($0.host)):\($0.port)" }
    }
}

public struct ConnectionSpeedTestResult: Equatable, Sendable {
    public var measurement: ConnectionSpeedMeasurement
    public var bandwidthAvailability: SpeedTestBandwidthAvailability
}

public enum ConnectionSpeedTest {
    typealias Probe = @Sendable (String, Int, Duration) async -> ProbeResult

    public static func quickLatency(profile: ConnectionProfile) async -> LatencyMeasurement? {
        await latency(profile: profile, attempts: 1, timeout: .milliseconds(1750))
    }

    /// Call only for the selected effective route. An optional existing SSH session
    /// and engine autodetect result must come from that same route.
    public static func measure(profile: ConnectionProfile, controlPath: String? = nil,
                               autoDetect: EngineAutoDetect? = nil,
                               sshCredential: SpeedTestSSHCredential? = nil) async -> ConnectionSpeedTestResult {
        let tcp = await latency(profile: profile, attempts: 10, timeout: .seconds(1))
        var bandwidth: (download: Double?, upload: Double?) = (nil, nil)
        let credential = controlPath == nil && sshCredential?.matches(profile) == true ? sshCredential : nil
        var availability = bandwidthAvailability(profile: profile, controlPath: controlPath, credential: credential)
        if availability == .measured, !Task.isCancelled {
            bandwidth.download = await SSHSpeedTest.measure(profile: profile, controlPath: controlPath,
                                                            credential: credential, direction: .download)
            // A password-authenticated download failure may be an authentication rejection.
            if !Task.isCancelled, credential == nil || bandwidth.download != nil {
                bandwidth.upload = await SSHSpeedTest.measure(profile: profile, controlPath: controlPath,
                                                              credential: credential, direction: .upload)
            }
            if bandwidth.download == nil, bandwidth.upload == nil { availability = .unavailable }
        }
        return result(latency: tcp, download: bandwidth.download, upload: bandwidth.upload,
                      availability: availability, autoDetect: autoDetect)
    }

    public static func needsSSHPassword(profile: ConnectionProfile, controlPath: String?,
                                        credential: SpeedTestSSHCredential? = nil) -> Bool {
        bandwidthAvailability(profile: profile, controlPath: controlPath, credential: credential) == .requiresSSHPassword
    }

    static func result(latency: LatencyMeasurement?, download: Double?, upload: Double?,
                       availability: SpeedTestBandwidthAvailability,
                       autoDetect: EngineAutoDetect?) -> ConnectionSpeedTestResult {
        let serverRtt = autoDetect.flatMap { $0.rttMs >= 0 && $0.rttMs.isFinite ? $0.rttMs : nil }
        let serverDownload = autoDetect.flatMap {
            $0.bandwidthKbps > 0 && $0.bandwidthKbps.isFinite ? $0.bandwidthKbps / 1000 : nil
        }
        let useServer = download == nil && serverDownload != nil
        let source: ConnectionSpeedMeasurement.BandwidthSource? = useServer ? .serverAutoDetect
            : (download == nil && upload == nil ? nil : .ssh)
        return ConnectionSpeedTestResult(measurement: ConnectionSpeedMeasurement(latency: latency,
            serverRttMilliseconds: serverRtt, downloadMbps: download ?? serverDownload, uploadMbps: upload,
            bandwidthSource: source), bandwidthAvailability: useServer ? .serverAutoDetect : availability)
    }

    /// A direct device is timed to its RDP server's reply (`RDPProbe`): a TCP connect would end at a
    /// local forwarder or TUN proxy.
    static func latency(profile: ConnectionProfile, attempts: Int, timeout: Duration,
                        probe: Probe? = nil) async -> LatencyMeasurement? {
        let host: String
        let port: Int
        let defaultProbe: Probe
        switch ReachabilityTarget.forProfile(profile) {
        case let .rdp(target, servicePort):
            (host, port) = (target, servicePort)
            defaultProbe = { await RDPProbe.probe(host: $0, port: $1, timeout: $2) }
        case let .ssh(target, servicePort):
            (host, port) = (target, servicePort)
            defaultProbe = { await TCPProbe.probe(host: $0, port: $1, timeout: $2) }
        case .viaJumpHost: return nil
        }
        let probe = probe ?? defaultProbe
        guard let host = DiagnosticEndpoint.normalizedHost(host), (1...65535).contains(port) else { return nil }
        var samples: [Double?] = []
        for _ in 0..<attempts {
            guard !Task.isCancelled else { return nil }
            let result = await probe(host, port, timeout)
            switch result {
            case .reachable(let milliseconds): samples.append(Double(milliseconds))
            case .cancelled: return nil
            default: samples.append(nil)
            }
        }
        return LatencyMeasurement(samples: samples)
    }

    static func bandwidthAvailability(profile: ConnectionProfile, controlPath: String?,
                                      credential: SpeedTestSSHCredential? = nil) -> SpeedTestBandwidthAvailability {
        guard profile.tunnel.isConfigured else { return .noSSH }
        guard DiagnosticEndpoint.normalizedHost(profile.tunnel.host) != nil,
              (1...65535).contains(profile.tunnel.port ?? 22),
              profile.tunnel.trimmedUsername.isEmpty || SSHTunnelOptions.isSafeWord(profile.tunnel.trimmedUsername)
        else { return .unavailable }
        if !profile.tunnel.enabled {
            guard let direct = DiagnosticEndpoint.normalizedHost(profile.host),
                  direct.lowercased() == DiagnosticEndpoint.normalizedHost(profile.tunnel.host)?.lowercased()
            else { return .differentRoute }
        }
        if controlPath == nil {
            if !profile.tunnel.trimmedJumpHosts.isEmpty { return .requiresSSHSession }
            if profile.tunnel.authentication == .password && credential?.matches(profile) != true { return .requiresSSHPassword }
        }
        return .measured
    }
}

/// Benchmarks an SSH stream without creating remote files. The output of ssh is
/// consumed only as the expected marker, byte stream or byte count.
enum SSHSpeedTest {
    enum Direction: Sendable { case download, upload }
    private static let limit = 64 * 1024 * 1024
    private static let marker = Data("SOLEIL_SPEED_V1\n".utf8)
    private static let downloadCommand = #"/bin/sh -c 'printf "SOLEIL_SPEED_V1\n"; exec /usr/bin/head -c 67108864 /dev/zero'"#
    private static let uploadCommand = #"/bin/sh -c 'printf "SOLEIL_SPEED_V1\n"; export LC_ALL=C; exec /usr/bin/wc -c'"#

    static func arguments(profile: ConnectionProfile, controlPath: String?,
                          credential: SpeedTestSSHCredential? = nil, direction: Direction) -> [String]? {
        let ssh = profile.tunnel
        guard ConnectionSpeedTest.bandwidthAvailability(profile: profile, controlPath: controlPath,
                                                         credential: credential) == .measured,
              let host = DiagnosticEndpoint.normalizedHost(ssh.host), (1...65535).contains(ssh.port ?? 22),
              ssh.trimmedUsername.isEmpty || SSHTunnelOptions.isSafeWord(ssh.trimmedUsername) else { return nil }
        var args = ["-F", "/dev/null", "-T", "-o", "ConnectTimeout=3",
                    "-o", "ConnectionAttempts=1", "-o", "Compression=no", "-o", "ClearAllForwardings=yes",
                    "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
                    "-o", "IgnoreUnknown=UseKeychain", "-o", "UseKeychain=no", "-o", "ControlMaster=no"]
        let neverPrompt = ["-o", "BatchMode=yes", "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no"]
        var username = ssh.trimmedUsername
        if let controlPath {
            guard controlPath.hasPrefix("/"), !controlPath.contains("%"),
                  !controlPath.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { return nil }
            args += neverPrompt + ["-S", controlPath, "-o", "ProxyCommand=/usr/bin/false",
                     "-o", "PubkeyAuthentication=no", "-o", "IdentityAgent=none"]
        } else if let credential, credential.matches(profile) {
            username = credential.loginUser
            args += ["-o", "ControlPath=none", "-o", "BatchMode=no", "-o", "NumberOfPasswordPrompts=1",
                     "-o", "PasswordAuthentication=yes", "-o", "KbdInteractiveAuthentication=yes",
                     "-o", "PreferredAuthentications=password,keyboard-interactive", "-o", "PubkeyAuthentication=no",
                     "-o", "IdentityAgent=none"]
        } else {
            args += neverPrompt + ["-o", "ControlPath=none", "-o", "PreferredAuthentications=publickey"]
            if ssh.authentication == .key {
                guard ssh.trimmedIdentityFile.hasPrefix("/"),
                      !ssh.trimmedIdentityFile.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
                else { return nil }
                args += ["-o", "IdentitiesOnly=yes", "-i", ssh.trimmedIdentityFile]
            }
        }
        args += ["-p", String(ssh.port ?? 22)]
        if !username.isEmpty { args += ["-l", username] }
        return args + ["--", host, direction == .download ? downloadCommand : uploadCommand]
    }

    static func measure(profile: ConnectionProfile, controlPath: String?, credential: SpeedTestSSHCredential?,
                        direction: Direction) async -> Double? {
        guard !Task.isCancelled,
              let args = arguments(profile: profile, controlPath: controlPath, credential: credential, direction: direction)
        else { return nil }
        let askpass: AskpassResponder?
        if controlPath == nil, let credential, credential.matches(profile) {
            guard let responder = try? AskpassResponder(secret: credential.password) else { return nil }
            askpass = responder
        } else {
            askpass = nil
        }
        defer { askpass?.stop() }
        return await transfer(executable: URL(fileURLWithPath: SSHTunnelCommand.executablePath), arguments: args,
                              direction: direction, limit: limit, askpass: askpass)
    }

    static func transfer(executable: URL, arguments: [String], direction: Direction, limit: Int,
                         maximumTransferTime: Duration = .seconds(3), askpass: AskpassResponder? = nil) async -> Double? {
        let stop = TransferStop()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { result in
                // Readiness waits run off the Swift executor, so a stalled peer does not block
                // other async work. Polling wakes immediately when another block fits the pipe.
                DispatchQueue.global(qos: .userInitiated).async {
                    result.resume(returning: transfer(executable: executable, arguments: arguments, direction: direction,
                                                     limit: limit, maximumTransferTime: maximumTransferTime,
                                                     stop: stop, askpass: askpass))
                }
            }
        } onCancel: {
            stop.cancel()
        }
    }

    private final class TransferStop: @unchecked Sendable {
        private let lock = NSLock()
        private var cancelled = false
        var isCancelled: Bool { lock.withLock { cancelled } }
        func cancel() { lock.withLock { cancelled = true } }
    }

    private static func transfer(executable: URL, arguments: [String], direction: Direction, limit: Int,
                                 maximumTransferTime: Duration, stop: TransferStop, askpass: AskpassResponder?) -> Double? {
        guard !stop.isCancelled else { return nil }
        SDLFreeRDPEngine.ignoreSIGPIPE()
        let output = Pipe()
        let input = Pipe()
        let process = Process()
        let reader = output.fileHandleForReading
        let writer = input.fileHandleForWriting
        var child: EngineChildIdentity?
        defer {
            askpass?.stop()
            try? reader.close()
            try? writer.close()
            stopProcess(process, child: child)
        }
        let readFD = reader.fileDescriptor
        let writeFD = writer.fileDescriptor
        guard fcntl(readFD, F_SETFL, O_NONBLOCK) == 0, fcntl(writeFD, F_SETFL, O_NONBLOCK) == 0 else { return nil }
        process.executableURL = executable
        process.arguments = arguments
        var environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C", "SSH_ASKPASS_REQUIRE": "never"]
        if let askpass {
            environment.merge(askpass.environment) { _, replacement in replacement }
        } else if let agent = ProcessInfo.processInfo.environment["SSH_AUTH_SOCK"] {
            environment["SSH_AUTH_SOCK"] = agent
        }
        process.environment = environment
        process.standardInput = direction == .download ? FileHandle.nullDevice : input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return nil }
        child = EngineChildIdentity(pid: process.processIdentifier)
        guard askpass == nil || child != nil else { return nil }
        askpass?.expect(parent: process.processIdentifier)
        try? output.fileHandleForWriting.close()
        if direction == .upload { try? input.fileHandleForReading.close() }
        guard let initial = readMarker(from: readFD, stop: stop) else { return nil }
        let start = ContinuousClock.now
        let deadline = start + maximumTransferTime
        let bytes: Int?
        if direction == .download {
            bytes = download(from: readFD, initialBytes: initial.count, limit: limit, deadline: deadline, stop: stop)
        } else {
            let written = upload(to: writeFD, limit: limit, deadline: deadline, stop: stop)
            try? writer.close()
            guard let written, written > 0,
                  let confirmation = readConfirmation(from: readFD, initial: initial, stop: stop),
                  (1...written).contains(confirmation) else { return nil }
            bytes = confirmation
        }
        guard let bytes, bytes > 0, !stop.isCancelled else { return nil }
        let time = start.duration(to: .now).components
        let seconds = Double(time.seconds) + Double(time.attoseconds) / 1e18
        return Double(bytes) * 8 / max(seconds, 0.001) / 1e6
    }

    private static func stopProcess(_ process: Process, child: EngineChildIdentity?) {
        guard process.isRunning else { return }
        process.terminate()
        let deadline = ContinuousClock.now + .milliseconds(100)
        while process.isRunning, ContinuousClock.now < deadline { usleep(10_000) }
        if process.isRunning, let child, child == EngineChildIdentity(pid: process.processIdentifier) {
            kill(process.processIdentifier, SIGKILL)
        }
    }

    private static func readMarker(from descriptor: Int32, stop: TransferStop) -> Data? {
        let deadline = ContinuousClock.now + .seconds(5)
        var received = Data()
        while !stop.isCancelled, .now < deadline {
            switch readBytes(from: descriptor) {
            case .data(let bytes):
                received.append(bytes)
                let prefix = received.prefix(marker.count)
                guard marker.starts(with: prefix) else { return nil }
                if received.count >= marker.count { return Data(received.dropFirst(marker.count)) }
            case .pending:
                guard waitFor(descriptor, events: Int16(POLLIN), deadline: deadline, stop: stop) else { return nil }
            case .ended: return nil
            }
        }
        return nil
    }

    private static func download(from descriptor: Int32, initialBytes: Int, limit: Int,
                                 deadline: ContinuousClock.Instant, stop: TransferStop) -> Int? {
        var total = min(initialBytes, limit)
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        while total < limit, !stop.isCancelled, .now < deadline {
            let count = buffer.withUnsafeMutableBytes { read(descriptor, $0.baseAddress, min(limit - total, $0.count)) }
            if count > 0 { total += count }
            else if count < 0 && retryable {
                if !waitFor(descriptor, events: Int16(POLLIN), deadline: deadline, stop: stop) { break }
            }
            else { return nil }
        }
        return total
    }

    private static func upload(to descriptor: Int32, limit: Int, deadline: ContinuousClock.Instant,
                               stop: TransferStop) -> Int? {
        let zeros = [UInt8](repeating: 0, count: 64 * 1024)
        var total = 0
        while total < limit, !stop.isCancelled, .now < deadline {
            let count = zeros.withUnsafeBytes { write(descriptor, $0.baseAddress, min(limit - total, $0.count)) }
            if count > 0 { total += count }
            else if count < 0 && retryable {
                if !waitFor(descriptor, events: Int16(POLLOUT), deadline: deadline, stop: stop) { break }
            }
            else { return nil }
        }
        return total
    }

    private static func readConfirmation(from descriptor: Int32, initial: Data, stop: TransferStop) -> Int? {
        let deadline = ContinuousClock.now + .seconds(2)
        var response = initial
        while response.count < 128, !stop.isCancelled, .now < deadline {
            if let newline = response.firstIndex(of: 0x0A) {
                return Int(String(decoding: response[..<newline], as: UTF8.self)
                    .trimmingCharacters(in: .whitespaces))
            }
            switch readBytes(from: descriptor) {
            case .data(let bytes): response.append(bytes)
            case .pending:
                guard waitFor(descriptor, events: Int16(POLLIN), deadline: deadline, stop: stop) else { return nil }
            case .ended: return nil
            }
        }
        return nil
    }

    private enum Read { case data(Data), pending, ended }

    private static func readBytes(from descriptor: Int32) -> Read {
        var bytes = [UInt8](repeating: 0, count: 16 * 1024)
        let count = bytes.withUnsafeMutableBytes { read(descriptor, $0.baseAddress, $0.count) }
        if count > 0 { return .data(Data(bytes.prefix(count))) }
        return count < 0 && retryable ? .pending : .ended
    }

    private static var retryable: Bool { errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR }

    private static func waitFor(_ descriptor: Int32, events: Int16,
                                deadline: ContinuousClock.Instant, stop: TransferStop) -> Bool {
        var item = pollfd(fd: descriptor, events: events, revents: 0)
        while !stop.isCancelled, ContinuousClock.now < deadline {
            let remaining = ContinuousClock.now.duration(to: deadline).components
            let milliseconds = remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000
            let result = poll(&item, 1, Int32(max(1, min(50, milliseconds))))
            if result > 0 { return true } // Read or write also checks EOF and pipe errors.
            if result < 0 && errno != EINTR { return false }
        }
        return false
    }
}
