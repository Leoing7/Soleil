import Foundation

/// For a device reached through a port forward that another app owns (SSH Deck, `ssh -L`, autossh), the RDP
/// engine only talks to localhost. Find the SSH process listening on that port and the server it is connected
/// to, so the session can time TCP handshakes to that server instead of showing the pre-connection latency.
public enum LocalForwardPeer {
    public struct Peer: Equatable, Sendable {
        public let host: String
        public let port: Int

        public init(host: String, port: Int) {
            self.host = host
            self.port = port
        }
    }

    static let lsofPath = "/usr/sbin/lsof"

    static func listenerArguments(port: Int) -> [String] {
        ["-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-Fpc"]
    }

    static func peerArguments(pid: Int32) -> [String] {
        ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"]
    }

    /// The first process in `lsof -F pc` output.
    static func parseListener(_ output: String) -> (pid: Int32, command: String)? {
        var pid: Int32?
        for line in output.split(separator: "\n") {
            if line.hasPrefix("p") {
                if pid != nil { break }
                pid = Int32(line.dropFirst())
            } else if line.hasPrefix("c"), let pid {
                return (pid, String(line.dropFirst()))
            }
        }
        return nil
    }

    /// The first connection in `lsof -F n` output whose remote end is not this Mac.
    static func parsePeer(_ output: String) -> Peer? {
        for line in output.split(separator: "\n") where line.hasPrefix("n") {
            guard let arrow = line.range(of: "->") else { continue }
            let remote = line[arrow.upperBound...]
            guard let colon = remote.lastIndex(of: ":"), let port = Int(remote[remote.index(after: colon)...]) else {
                continue
            }
            var host = String(remote[..<colon])
            if host.hasPrefix("["), host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
            guard !host.isEmpty, !SessionProbeTarget.isLoopback(host) else { continue }
            return Peer(host: host, port: port)
        }
        return nil
    }

    /// Only time handshakes to an SSH server: a second connection to an RDP port can end the user's session.
    static func isSafeToProbe(command: String, peer: Peer, rdpPort: Int) -> Bool {
        command.lowercased().contains("ssh") && peer.port != rdpPort && peer.port != 3389
    }

    /// The SSH server behind a local forward on `port`; nil when nothing SSH-like is listening there.
    public static func resolve(port: Int, rdpPort: Int) async -> Peer? {
        guard let listener = parseListener(await run(listenerArguments(port: port))),
              let peer = parsePeer(await run(peerArguments(pid: listener.pid))),
              isSafeToProbe(command: listener.command, peer: peer, rdpPort: rdpPort) else { return nil }
        return peer
    }

    private static func run(_ arguments: [String]) async -> String {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: lsofPath)
                process.arguments = arguments
                let output = Pipe()
                process.standardOutput = output
                process.standardError = FileHandle.nullDevice
                guard (try? process.run()) != nil else { return continuation.resume(returning: "") }
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                continuation.resume(returning: String(decoding: data, as: UTF8.self))
            }
        }
    }
}
