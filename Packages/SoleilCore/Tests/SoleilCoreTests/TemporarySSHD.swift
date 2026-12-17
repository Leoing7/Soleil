import Darwin
import Foundation
@testable import SoleilCore

/// A throwaway `sshd` on 127.0.0.1 for the current user, with its own host key and one
/// authorized client key. Public key logins only; it never touches `~/.ssh`.
final class TemporarySSHD {
    let directory: URL
    let port: Int
    let clientKey: String
    let knownHosts: String
    private let process = Process()

    /// Options for ssh run by the code under test, so nothing is written to the real known_hosts.
    var sshOptions: [String] { ["-o", "UserKnownHostsFile=\(knownHosts)", "-o", "GlobalKnownHostsFile=/dev/null"] }

    var tunnelOptions: SSHTunnelOptions {
        SSHTunnelOptions(enabled: false, host: "127.0.0.1", port: port, username: NSUserName(),
                         authentication: .key, identityFile: clientKey)
    }

    /// nil when this machine cannot run an unprivileged sshd.
    init?() {
        guard FileManager.default.isExecutableFile(atPath: "/usr/sbin/sshd"),
              let port = Self.freePort() else { return nil }
        var template = Array(FileManager.default.temporaryDirectory
            .appendingPathComponent("soleil-sshd-XXXXXX").path.utf8CString)
        guard let created = mkdtemp(&template) else { return nil }
        directory = URL(fileURLWithPath: String(cString: created), isDirectory: true)
        self.port = port
        clientKey = directory.appendingPathComponent("client_key").path
        knownHosts = directory.appendingPathComponent("known_hosts").path
        let hostKey = directory.appendingPathComponent("host_key").path
        let authorized = directory.appendingPathComponent("authorized_keys").path
        guard Self.keygen(hostKey), Self.keygen(clientKey),
              let publicKey = try? String(contentsOfFile: clientKey + ".pub", encoding: .utf8),
              (try? publicKey.write(toFile: authorized, atomically: true, encoding: .utf8)) != nil else {
            try? FileManager.default.removeItem(at: directory)
            return nil
        }
        let config = """
        Port \(port)
        ListenAddress 127.0.0.1
        HostKey \(hostKey)
        AuthorizedKeysFile \(authorized)
        PidFile \(directory.appendingPathComponent("sshd.pid").path)
        UsePAM no
        PasswordAuthentication no
        KbdInteractiveAuthentication no
        StrictModes no
        # The readiness probe disconnects without logging in; OpenSSH 9.8+ would penalize that.
        PerSourcePenalties no
        AllowUsers \(NSUserName())
        Subsystem sftp /usr/libexec/sftp-server

        """
        let configPath = directory.appendingPathComponent("sshd_config").path
        guard (try? config.write(toFile: configPath, atomically: true, encoding: .utf8)) != nil else {
            try? FileManager.default.removeItem(at: directory)
            return nil
        }
        process.executableURL = URL(fileURLWithPath: "/usr/sbin/sshd")
        process.arguments = ["-D", "-f", configPath, "-E", directory.appendingPathComponent("log").path]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch {
            try? FileManager.default.removeItem(at: directory)
            return nil
        }
        // Wait until sshd answers with its banner, not only accepts the connection.
        for _ in 0..<50 where !Self.sendsBanner(port: port) { usleep(50_000) }
        guard Self.sendsBanner(port: port) else {
            stop()
            return nil
        }
    }

    private var stopped = false

    /// Once: `defer { stop() }` and `deinit` both call it, and a second removal of the
    /// already deleted folder fails.
    func stop() {
        guard !stopped else { return }
        stopped = true
        if process.isRunning {
            process.terminate()
            // waitUntilExit needs a run loop, which async tests do not have.
            for _ in 0..<100 where process.isRunning { usleep(20_000) }
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        if let keep = ProcessInfo.processInfo.environment["SOLEIL_TEST_SSHD_LOGS"],
           let log = try? String(contentsOf: directory.appendingPathComponent("log"), encoding: .utf8) {
            try? log.write(toFile: keep + "/" + directory.lastPathComponent + ".log", atomically: true, encoding: .utf8)
        }
        if FileManager.default.fileExists(atPath: directory.path) {
            try? FileManager.default.removeItem(at: directory)
        }
    }

    deinit { stop() }

    private static func keygen(_ path: String) -> Bool {
        let keygen = Process()
        keygen.executableURL = URL(fileURLWithPath: "/usr/bin/ssh-keygen")
        keygen.arguments = ["-q", "-t", "ed25519", "-N", "", "-C", "soleil-test", "-f", path]
        keygen.standardOutput = FileHandle.nullDevice
        keygen.standardError = FileHandle.nullDevice
        guard (try? keygen.run()) != nil else { return false }
        keygen.waitUntilExit()
        return keygen.terminationStatus == 0
    }

    /// Connects and reads the `SSH-2.0-…` identification line (1 s at most).
    private static func sendsBanner(port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var timeout = timeval(tv_sec: 1, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(UInt16(port).bigEndian)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard connected == 0 else { return false }
        var buffer = [UInt8](repeating: 0, count: 64)
        let count = read(fd, &buffer, buffer.count)
        return count >= 4 && buffer[0..<4] == Array("SSH-".utf8)[0..<4]
    }

    private static func freePort() -> Int? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = 0
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard bound == 0 else { return nil }
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let named = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &length) }
        }
        guard named == 0 else { return nil }
        return Int(UInt16(bigEndian: address.sin_port))
    }
}
