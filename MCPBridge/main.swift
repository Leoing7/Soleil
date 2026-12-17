// soleil-mcp: the stdio MCP server AI clients start. It copies stdin to Soleil's local MCP
// socket and the socket to stdout, unchanged; Soleil.app speaks the protocol and decides what
// is shared. Logs go to stderr only (stdout carries protocol messages).
import Darwin
import Foundation

func log(_ message: String) {
    FileHandle.standardError.write(Data("soleil-mcp: \(message)\n".utf8))
}

let socketPath: String = {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
    return base.appendingPathComponent("Soleil/MCP/mcp.sock").path
}()

func connectSocket() -> Int32? {
    var info = stat()
    guard lstat(socketPath, &info) == 0, (info.st_mode & S_IFMT) == S_IFSOCK, info.st_uid == getuid() else {
        return nil
    }
    var address = sockaddr_un()
    let bytes = Array(socketPath.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    let connected = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    var uid: uid_t = 0
    var gid: gid_t = 0
    guard connected == 0, getpeereid(fd, &uid, &gid) == 0, uid == getuid() else {
        close(fd)
        return nil
    }
    var noSIGPIPE: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSIGPIPE, socklen_t(MemoryLayout<Int32>.size))
    return fd
}

/// The Soleil.app this bridge is inside (Contents/Helpers/soleil-mcp).
func launchApp() {
    let executable = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    let app = executable.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = app.pathExtension == "app" ? ["-g", app.path] : ["-g", "-b", "io.github.leoing7.soleil"]
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try? process.run()
    process.waitUntilExit()
}

func copyAll(from source: Int32, to destination: Int32) -> Bool {
    var buffer = [UInt8](repeating: 0, count: 65_536)
    while true {
        let count = read(source, &buffer, buffer.count)
        if count < 0, errno == EINTR { continue }
        guard count > 0 else { return count == 0 }
        var offset = 0
        while offset < count {
            let written = buffer.withUnsafeBytes { write(destination, $0.baseAddress! + offset, count - offset) }
            if written < 0, errno == EINTR { continue }
            guard written > 0 else { return false }
            offset += written
        }
    }
}

signal(SIGPIPE, SIG_IGN)
var fd = connectSocket()
if fd == nil {
    log("Soleil is not running; starting it")
    launchApp()
    for _ in 0..<60 where fd == nil {
        usleep(250_000)
        fd = connectSocket()
    }
}
guard let socket = fd else {
    log("could not reach Soleil at \(socketPath). Open Soleil and try again.")
    exit(1)
}

let upstream = Thread {
    _ = copyAll(from: STDIN_FILENO, to: socket)
    shutdown(socket, SHUT_WR) // the client is done; replies may still be on their way
}
upstream.start()
_ = copyAll(from: socket, to: STDOUT_FILENO)
exit(0)
