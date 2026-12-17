import Foundation

public enum MagicPacket {
    public static func data(for mac: MACAddress) -> Data {
        var packet = Data(repeating: 0xff, count: 6)
        for _ in 0..<16 { packet.append(contentsOf: mac.bytes) }
        return packet
    }
}
