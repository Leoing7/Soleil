import Darwin
import Foundation

public enum AskpassError: Error, Equatable, LocalizedError {
    case setupFailed(String)

    public var errorDescription: String? {
        switch self {
        case .setupFailed(let reason): return "无法准备 SSH 密码应答：\(reason)"
        }
    }
}

/// Answers ssh's password prompt without the password touching argv, the
/// environment or a file.
///
/// ssh runs `SSH_ASKPASS`, a two-line script in a private (0700) directory that
/// connects to a Unix socket next to it (the script `exec`s `nc`, so `nc` is a
/// direct child of ssh). The responder writes the password to a client only if
/// that client's parent is the ssh process registered with `expect(parent:)`,
/// and only `maxAnswers` times. Jump-host ssh processes (`-J`) are one level
/// deeper and get nothing, so the password never reaches a jump server.
public final class AskpassResponder: @unchecked Sendable {
    public let directory: URL
    public let socketPath: String
    public let scriptPath: String

    private let secret: Data
    private let maxAnswers: Int
    private let lock = NSLock()
    private var expectedParent: pid_t = 0
    private var answers = 0
    private var stopped = false
    private var listenFD: Int32 = -1

    /// - Parameter baseDirectory: must give a socket path under 104 bytes; `$TMPDIR` does.
    public init(secret: String, maxAnswers: Int = 1,
                baseDirectory: URL = FileManager.default.temporaryDirectory) throws {
        self.secret = Data((secret + "\n").utf8)
        self.maxAnswers = maxAnswers

        var template = Array(baseDirectory.appendingPathComponent("soleil-XXXXXXXX").path.utf8CString)
        guard let created = mkdtemp(&template) else {
            throw AskpassError.setupFailed(String(cString: strerror(errno)))
        }
        directory = URL(fileURLWithPath: String(cString: created), isDirectory: true)
        socketPath = directory.appendingPathComponent("s").path
        scriptPath = directory.appendingPathComponent("askpass").path

        do {
            let script = "#!/bin/sh\nexec /usr/bin/nc -U -d \"$SOLEIL_ASKPASS_SOCKET\"\n"
            try Data(script.utf8).write(to: URL(fileURLWithPath: scriptPath))
            guard chmod(scriptPath, 0o700) == 0 else {
                throw AskpassError.setupFailed(String(cString: strerror(errno)))
            }
            try listen()
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }

    deinit {
        stop()
    }

    /// For ssh's environment: no secret, only where to ask.
    public var environment: [String: String] {
        ["SSH_ASKPASS": scriptPath,
         "SSH_ASKPASS_REQUIRE": "force",
         "SOLEIL_ASKPASS_SOCKET": socketPath,
         // Older OpenSSH only uses SSH_ASKPASS when DISPLAY is set.
         "DISPLAY": ProcessInfo.processInfo.environment["DISPLAY"] ?? ":0"]
    }

    /// The ssh process whose askpass children may get the password.
    public func expect(parent pid: pid_t) {
        lock.withLock { expectedParent = pid }
    }

    /// Whether ssh asked (and got an answer) at least once.
    public var wasAsked: Bool {
        lock.withLock { answers > 0 }
    }

    /// Stops answering and removes the directory. Safe to call more than once.
    public func stop() {
        let alreadyStopped: Bool = lock.withLock {
            defer { stopped = true }
            return stopped
        }
        guard !alreadyStopped else { return }
        try? FileManager.default.removeItem(at: directory)
    }

    // MARK: - Socket

    private func listen() throws {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw AskpassError.setupFailed(String(cString: strerror(errno))) }

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        let capacity = MemoryLayout.size(ofValue: address.sun_path)
        guard pathBytes.count < capacity else {
            close(fd)
            throw AskpassError.setupFailed("套接字路径过长")
        }
        withUnsafeMutableBytes(of: &address.sun_path) { raw in
            raw.copyBytes(from: pathBytes)
            raw[pathBytes.count] = 0
        }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0, chmod(socketPath, 0o600) == 0, Darwin.listen(fd, 4) == 0 else {
            let reason = String(cString: strerror(errno))
            close(fd)
            throw AskpassError.setupFailed(reason)
        }
        listenFD = fd

        let thread = Thread { [weak self] in self?.serve(fd) }
        thread.name = "Soleil askpass"
        thread.start()
    }

    private func serve(_ fd: Int32) {
        defer { close(fd) }
        while true {
            if lock.withLock({ stopped }) { return }
            var poller = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            guard poll(&poller, 1, 200) > 0 else { continue }
            let client = accept(fd, nil, nil)
            guard client >= 0 else { continue }
            answer(client)
            close(client)
        }
    }

    private func answer(_ client: Int32) {
        var peer: pid_t = 0
        var length = socklen_t(MemoryLayout<pid_t>.size)
        guard getsockopt(client, SOL_LOCAL, LOCAL_PEERPID, &peer, &length) == 0, peer > 0 else { return }

        // `expect(parent:)` follows `Process.run()` at once; ssh cannot ask
        // before it has connected, but do not refuse because of that race.
        for _ in 0..<20 where lock.withLock({ expectedParent == 0 && !stopped }) {
            usleep(100_000)
        }
        let allowed: Bool = lock.withLock {
            guard !stopped, answers < maxAnswers, expectedParent > 0,
                  Self.isDescendant(peer, of: expectedParent, maxDepth: 1) else { return false }
            answers += 1
            return true
        }
        guard allowed else { return }
        secret.withUnsafeBytes { raw in
            var offset = 0
            while offset < raw.count {
                let written = write(client, raw.baseAddress! + offset, raw.count - offset)
                if written <= 0 { break }
                offset += written
            }
        }
    }

    /// Whether `ancestor` is the parent (depth 1) or grandparent (depth 2) of `pid`.
    static func isDescendant(_ pid: pid_t, of ancestor: pid_t, maxDepth: Int) -> Bool {
        var current = pid
        for _ in 0..<maxDepth {
            guard let parent = parentPID(of: current), parent > 1 else { return false }
            if parent == ancestor { return true }
            current = parent
        }
        return false
    }

    static func parentPID(of pid: pid_t) -> pid_t? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
        return info.kp_eproc.e_ppid
    }
}
