import Foundation
import Network

/// The latency of the remote desktop itself: the time from the TCP connection to the RDP server's reply
/// to an X.224 connection request, the first message of every RDP connection. It carries no user name,
/// cookie or credentials, and the connection is closed right after the reply.
///
/// A TCP connect alone ends at the first forwarder on the way: an SSH `-L` port (SSH Deck, Soleil's own
/// tunnel) or a TUN proxy (Clash). Those accept at once, in about a millisecond, whether or not the
/// machine behind them is up. Through a forwarder the reply time also includes the forwarder's own
/// connection to the far side, as every new RDP connection does.
public enum RDPProbe {
    /// TPKT (version 3, 19 bytes), X.224 Connection Request, RDP_NEG_REQ asking for TLS or CredSSP.
    static let connectionRequest: [UInt8] = [
        0x03, 0x00, 0x00, 0x13,
        0x0E, 0xE0, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x08, 0x00, 0x03, 0x00, 0x00, 0x00,
    ]

    enum Reply: Equatable { case rdp, notRDP, incomplete }

    /// A TPKT header followed by an X.224 connection confirm, or the disconnect or error of a server
    /// that turns this request down. Any of them means an RDP server answered.
    static func classify(_ bytes: [UInt8]) -> Reply {
        if bytes.count >= 1, bytes[0] != 0x03 { return .notRDP }
        if bytes.count >= 2, bytes[1] != 0x00 { return .notRDP }
        guard bytes.count >= 6 else { return .incomplete }
        let length = Int(bytes[2]) << 8 | Int(bytes[3])
        guard length >= 7, bytes[4] >= 2 else { return .notRDP }
        switch bytes[5] & 0xF0 {
        case 0xD0, 0x80, 0x70: return .rdp
        default: return .notRDP
        }
    }

    /// `.refused` when the connection closes without a reply (a forwarder whose far side is down),
    /// `.otherError` when something other than an RDP server answers.
    public static func probe(host: String, port: Int, timeout: Duration = .seconds(2)) async -> ProbeResult {
        await TCPProbe.probe(host: host, port: port, timeout: timeout, exchange: { connection, finish in
            let sent = ContinuousClock.now
            connection.send(content: Data(connectionRequest), completion: .contentProcessed { error in
                if error != nil { finish(.otherError) }
            })
            receive(on: connection, after: [], sent: sent, finish: finish)
        })
    }

    private static func receive(on connection: NWConnection, after received: [UInt8], sent: ContinuousClock.Instant,
                                finish: @escaping @Sendable (ProbeResult) -> Void) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64) { data, _, isComplete, error in
            let bytes = received + (data.map { [UInt8]($0) } ?? [])
            switch classify(bytes) {
            case .rdp:
                finish(.reachable(latencyMilliseconds: TCPProbe.milliseconds(sent.duration(to: .now))))
            case .notRDP:
                finish(.otherError)
            case .incomplete where error != nil || isComplete:
                finish(bytes.isEmpty ? .refused : .otherError)
            case .incomplete:
                receive(on: connection, after: bytes, sent: sent, finish: finish)
            }
        }
    }
}

extension ReachabilityTarget {
    /// An RDP target is asked through `RDPProbe`; an SSH target only shows that the tunnel entry is up,
    /// so a plain TCP connect is enough there.
    public func probe(timeout: Duration = .seconds(2)) async -> ProbeResult? {
        switch self {
        case let .rdp(host, port): await RDPProbe.probe(host: host, port: port, timeout: timeout)
        case let .ssh(host, port): await TCPProbe.probe(host: host, port: port, timeout: timeout)
        case .viaJumpHost: nil
        }
    }
}
