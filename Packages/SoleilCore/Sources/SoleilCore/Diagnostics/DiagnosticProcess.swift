import Darwin
import Foundation

enum DiagnosticProcess {
    struct Output: Sendable {
        let status: Int32
        let text: String
    }

    /// Fixed local tools only. Output is drained in memory and never inherited by the app log.
    static func run(_ executable: URL, _ arguments: [String], timeout: Duration = .seconds(4),
                    maxBytes: Int = 64 * 1024, keepSSHAgent: Bool = false) async -> Output? {
        guard !Task.isCancelled else { return nil }
        let process = Process()
        let output = Pipe()
        let reader = output.fileHandleForReading
        let pipeWriter = output.fileHandleForWriting
        let descriptor = reader.fileDescriptor
        guard fcntl(descriptor, F_SETFL, O_NONBLOCK) == 0 else { return nil }
        process.executableURL = executable
        process.arguments = arguments
        var environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "C", "LC_ALL": "C",
                           "SSH_ASKPASS_REQUIRE": "never"]
        if keepSSHAgent, let socket = ProcessInfo.processInfo.environment["SSH_AUTH_SOCK"] {
            environment["SSH_AUTH_SOCK"] = socket
        }
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = output
        defer { try? reader.close() }
        do { try process.run() } catch { return nil }
        try? pipeWriter.close()
        defer { if process.isRunning { kill(process.processIdentifier, SIGKILL) } }

        let deadline = ContinuousClock.now + timeout
        var collected = Data()
        var bytes = [UInt8](repeating: 0, count: 8192)
        while !Task.isCancelled, ContinuousClock.now < deadline {
            let count = bytes.withUnsafeMutableBytes { read(descriptor, $0.baseAddress, $0.count) }
            if count > 0 {
                guard count <= maxBytes - collected.count else { return nil }
                collected.append(contentsOf: bytes.prefix(count))
            } else if count == 0 && !process.isRunning {
                guard process.terminationReason == .exit else { return nil }
                return Output(status: process.terminationStatus, text: String(decoding: collected, as: UTF8.self))
            } else if count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR {
                return nil
            } else {
                try? await Task.sleep(for: .milliseconds(20))
            }
        }
        return nil
    }
}
