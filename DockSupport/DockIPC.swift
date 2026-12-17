import Darwin
import Foundation

struct DockProxyIdentity: Codable, Hashable, Sendable {
    let profileID: UUID
    let bundleID: String

    var isValid: Bool {
        let prefix = "io.github.leoing7.soleil.remoteapp."
        guard bundleID.hasPrefix(prefix), bundleID.utf8.count == prefix.count + 16 else { return false }
        return bundleID.utf8.dropFirst(prefix.count).allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}

enum DockIPC {
    enum ExitReason: String, Codable, Sendable {
        case noWindows, authenticationFailed, disconnected, versionTooOld, userQuit
        case disabled, connectionLost

        /// Only transport loss should trigger a replacement on an unchanged group.
        var suppressesRestart: Bool { self == .userQuit }
    }

    struct Request: Codable, Sendable {
        enum Action: String, Codable, Sendable { case status, activate, window, exiting }
        let proxy: DockProxyIdentity
        let action: Action
        var window: UInt32?
        var sentAt: UInt64?
        var reason: ExitReason?
    }

    struct Window: Codable, Sendable {
        let id: UInt32
        let title: String
    }

    struct Reply: Codable, Sendable {
        let windows: [Window]
        var enginePID: pid_t?
        var reason: ExitReason?
    }

    static let maximumPacket = 16 * 1024
    static var directory: String { "/private/tmp/soleil-dock-\(getuid())" }
    private static var socketPath: String { directory + "/control" }
    static var now: UInt64 { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }

    static func listen() -> (socket: Int32, lock: Int32)? {
        if mkdir(directory, 0o700) < 0 && errno != EEXIST { return nil }
        var info = stat()
        guard lstat(directory, &info) == 0, info.st_uid == getuid(),
              info.st_mode & (S_IFMT | 0o777) == S_IFDIR | 0o700 else { return nil }
        let lease = open(directory + "/listener", O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_RDWR, 0o600)
        guard lease >= 0 else { return nil }
        guard flock(lease, LOCK_EX | LOCK_NB) == 0 else { close(lease); return nil }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { close(lease); return nil }
        unlink(socketPath)
        guard withAddress({ bind(fd, $0, $1) }) == 0, chmod(socketPath, 0o600) == 0,
              Darwin.listen(fd, 24) == 0, fcntl(fd, F_SETFL, O_NONBLOCK) == 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 else { close(fd); close(lease); return nil }
        return (fd, lease)
    }

    static func stopListening(socket: Int32, lock: Int32) {
        close(socket)
        unlink(socketPath)
        close(lock)
    }

    static func request(_ request: Request, timeoutMicros: Int32 = 750_000) -> Reply? {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        configure(fd, timeoutMicros: timeoutMicros)
        guard withAddress({ Darwin.connect(fd, $0, $1) }) == 0, peerPID(fd) != nil,
              write(request, to: fd), shutdown(fd, SHUT_WR) == 0
        else { return nil }
        return read(Reply.self, from: fd)
    }

    static func configure(_ fd: Int32, timeoutMicros: Int32 = 750_000) {
        // Darwin can inherit O_NONBLOCK on accepted sockets. Use the bounded
        // receive timeout below so the server can wait for the rest of a frame.
        let flags = fcntl(fd, F_GETFL)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags & ~O_NONBLOCK) }
        var time = timeval(tv_sec: 0, tv_usec: timeoutMicros)
        var noSIGPIPE: Int32 = 1
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &time, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &time, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSIGPIPE, socklen_t(MemoryLayout<Int32>.size))
    }

    static func peerPID(_ fd: Int32) -> pid_t? {
        var euid: uid_t = 0
        var egid: gid_t = 0
        var pid: pid_t = 0
        var length = socklen_t(MemoryLayout<pid_t>.size)
        guard getpeereid(fd, &euid, &egid) == 0, euid == getuid(),
              getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0, pid > 0 else { return nil }
        return pid
    }

    static func read<T: Decodable>(_ type: T.Type, from fd: Int32) -> T? {
        var bytes = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        let deadline = now + 800_000_000
        while bytes.count < maximumPacket && now < deadline {
            let size = buffer.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
            guard size >= 0 else { return nil }
            if size == 0 { return try? JSONDecoder().decode(type, from: bytes) }
            bytes.append(contentsOf: buffer.prefix(size))
        }
        return nil
    }

    @discardableResult
    static func write<T: Encodable>(_ value: T, to fd: Int32) -> Bool {
        guard let bytes = try? JSONEncoder().encode(value), bytes.count < maximumPacket else { return false }
        let deadline = now + 800_000_000
        return bytes.withUnsafeBytes { data in
            guard let address = data.baseAddress else { return false }
            var written = 0
            while written < data.count && now < deadline {
                let size = Darwin.write(fd, address + written, data.count - written)
                guard size > 0 else { return false }
                written += size
            }
            return written == data.count
        }
    }

    private static func withAddress(_ f: (UnsafePointer<sockaddr>, socklen_t) -> Int32) -> Int32 {
        var address = sockaddr_un()
        let bytes = Array(socketPath.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { return -1 }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        return withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                f($0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
    }
}
