import Foundation

public struct NetworkTuningOptions: Codable, Hashable, Sendable {
    public var sshDisableCompression: Bool
    public var sshPreferLowLatencyCiphers: Bool
    public var sshInteractiveQoS: Bool
    public var rdpInteractiveQoS: Bool

    public init(sshDisableCompression: Bool = false, sshPreferLowLatencyCiphers: Bool = false,
                sshInteractiveQoS: Bool = false, rdpInteractiveQoS: Bool = false) {
        self.sshDisableCompression = sshDisableCompression
        self.sshPreferLowLatencyCiphers = sshPreferLowLatencyCiphers
        self.sshInteractiveQoS = sshInteractiveQoS
        self.rdpInteractiveQoS = rdpInteractiveQoS
    }

    enum CodingKeys: String, CodingKey {
        case sshDisableCompression, sshPreferLowLatencyCiphers, sshInteractiveQoS, rdpInteractiveQoS
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(sshDisableCompression: try values.decodeIfPresent(Bool.self, forKey: .sshDisableCompression) ?? false,
                  sshPreferLowLatencyCiphers: try values.decodeIfPresent(Bool.self, forKey: .sshPreferLowLatencyCiphers) ?? false,
                  sshInteractiveQoS: try values.decodeIfPresent(Bool.self, forKey: .sshInteractiveQoS) ?? false,
                  rdpInteractiveQoS: try values.decodeIfPresent(Bool.self, forKey: .rdpInteractiveQoS) ?? false)
    }
}

extension NetworkTuningOptions {
    var sshArguments: [String] {
        var arguments: [String] = []
        if sshDisableCompression { arguments += ["-o", "Compression=no"] }
        if sshPreferLowLatencyCiphers {
            arguments += ["-o", "Ciphers=^aes128-gcm@openssh.com,chacha20-poly1305@openssh.com"]
        }
        if sshInteractiveQoS { arguments += ["-o", "IPQoS=af41"] }
        return arguments
    }
}
