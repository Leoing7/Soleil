import Foundation

public struct MACAddress: Hashable, Sendable, CustomStringConvertible {
    public let bytes: [UInt8]

    public init?(parsing text: String) {
        let value = text.trimmingCharacters(in: .whitespaces)
        let hex: String
        if value.contains(":") || value.contains("-") {
            let separator: Character = value.contains(":") ? ":" : "-"
            let groups = value.split(separator: separator, omittingEmptySubsequences: false)
            guard groups.count == 6, groups.allSatisfy({ $0.utf8.count == 2 }) else { return nil }
            hex = groups.joined()
        } else if value.contains(".") {
            let groups = value.split(separator: ".", omittingEmptySubsequences: false)
            guard groups.count == 3, groups.allSatisfy({ $0.utf8.count == 4 }) else { return nil }
            hex = groups.joined()
        } else {
            hex = value
        }

        let digits = Array(hex.utf8)
        guard digits.count == 12, digits.allSatisfy({
            (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0)
        }) else { return nil }

        bytes = stride(from: 0, to: digits.count, by: 2).compactMap { index in
            UInt8(String(decoding: digits[index...index + 1], as: UTF8.self), radix: 16)
        }
    }

    public var description: String { bytes.map { String(format: "%02x", $0) }.joined(separator: ":") }
}

public struct WakeOptions: Codable, Hashable, Sendable {
    public static let defaultBroadcast = "255.255.255.255"
    public static let defaultPort = 9
    public static let defaultWaitSeconds = 90
    public static let waitRange = 30...300

    public var mac: String
    public var broadcast: String
    public var port: Int
    public var wakeBeforeConnect: Bool
    public var waitSeconds: Int
    public var sshCommand: String

    public init(mac: String = "", broadcast: String = Self.defaultBroadcast, port: Int = Self.defaultPort,
                wakeBeforeConnect: Bool = false, waitSeconds: Int = Self.defaultWaitSeconds,
                sshCommand: String = "") {
        self.mac = mac
        self.broadcast = broadcast
        self.port = port
        self.wakeBeforeConnect = wakeBeforeConnect
        self.waitSeconds = waitSeconds
        self.sshCommand = sshCommand
    }

    enum CodingKeys: String, CodingKey { case mac, broadcast, port, wakeBeforeConnect, waitSeconds, sshCommand }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(mac: try values.decodeIfPresent(String.self, forKey: .mac) ?? "",
                  broadcast: try values.decodeIfPresent(String.self, forKey: .broadcast) ?? Self.defaultBroadcast,
                  port: try values.decodeIfPresent(Int.self, forKey: .port) ?? Self.defaultPort,
                  wakeBeforeConnect: try values.decodeIfPresent(Bool.self, forKey: .wakeBeforeConnect) ?? false,
                  waitSeconds: try values.decodeIfPresent(Int.self, forKey: .waitSeconds) ?? Self.defaultWaitSeconds,
                  sshCommand: try values.decodeIfPresent(String.self, forKey: .sshCommand) ?? "")
    }

    public var macAddress: MACAddress? { MACAddress(parsing: mac) }
}
