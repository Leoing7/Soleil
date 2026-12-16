import CryptoKit
import Foundation

public enum PairingError: LocalizedError, Equatable, Sendable {
    case invalidLink, invalidEnvelope, invalidConfig, configTooLarge, responseTooLarge
    case requestFailed, redirect, timedOut

    public var errorDescription: String? {
        switch self {
        case .invalidLink: "配对链接无效，请在电脑上重新生成"
        case .invalidEnvelope: "配对响应无效或无法解密，请重新配对"
        case .invalidConfig: "配对配置中的字段无效，请在电脑上重新生成"
        case .configTooLarge: "配对配置过大，请在电脑上拆分本次导入"
        case .responseTooLarge: "配对响应超过 4 MiB"
        case .requestFailed: "无法读取配对配置，请检查局域网和电脑上的配对窗口"
        case .redirect: "配对服务返回了重定向"
        case .timedOut: "读取配对配置超时，请重新配对"
        }
    }
}

public struct PairLink: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public let host: String
    public let port: UInt16
    let claim: String
    private let secret: SymmetricKey

    public var description: String { "SSH Deck 配对链接" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: [(label: String?, value: Any)]()) }

    public init(_ link: String, allowLoopback: Bool = false) throws {
        let prefix = "sshdeck://pair?"
        guard link.utf8.count <= 256, link.hasPrefix(prefix) else { throw PairingError.invalidLink }
        let components = link.dropFirst(prefix.count).split(separator: "&", omittingEmptySubsequences: false)
        guard components.count == 3 else { throw PairingError.invalidLink }
        var query: [Substring: String] = [:]
        for component in components {
            let values = component.split(separator: "=", omittingEmptySubsequences: false)
            guard values.count == 2, query.updateValue(String(values[1]), forKey: values[0]) == nil else {
                throw PairingError.invalidLink
            }
        }
        guard query["v"] == "1",
              let target = query["u"], let address = target.removingPercentEncoding,
              Self.canonicalEncoding(address) == Self.uppercaseEscapes(target),
              let parts = try? Self.addressPattern.wholeMatch(in: address),
              Self.isLAN(String(parts.1), allowLoopback: allowLoopback),
              let port = UInt16(parts.2),
              let encoded = query["k"], encoded.utf8.count == 43,
              var bytes = Data(base64Encoded: encoded.replacingOccurrences(of: "-", with: "+")
                  .replacingOccurrences(of: "_", with: "/") + "="),
              bytes.count == 32, Self.base64URL(bytes) == encoded else { throw PairingError.invalidLink }
        defer { bytes.resetBytes(in: bytes.startIndex..<bytes.endIndex) }
        self.host = String(parts.1)
        self.port = port
        self.claim = String(parts.3)
        self.secret = SymmetricKey(data: bytes)
    }

    private static var addressPattern: Regex<(Substring, Substring, Substring, Substring)> {
        /http:\/\/([0-9.]+):([1-9][0-9]{0,4})\/([A-Za-z0-9_-]{16,64})/
    }

    private static func canonicalEncoding(_ text: String) -> String? {
        text.addingPercentEncoding(withAllowedCharacters: CharacterSet(
            charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()"
        ))
    }

    private static func uppercaseEscapes(_ input: String) -> String {
        var bytes = Array(input.utf8)
        for index in bytes.indices where bytes[index] == 37 && index + 2 < bytes.count {
            for offset in (index + 1)...(index + 2) where (97...102).contains(bytes[offset]) {
                bytes[offset] -= 32
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private static func isLAN(_ host: String, allowLoopback: Bool) -> Bool {
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        let digits = octets.compactMap { UInt8($0) }
        guard octets.count == 4, digits.count == 4,
              digits.map(String.init).joined(separator: ".") == host else { return false }
        let first = digits[0]
        let second = digits[1]
        return first == 10 || (first == 172 && (16...31).contains(second))
            || (first == 192 && second == 168) || (first == 100 && (64...127).contains(second))
            || (allowLoopback && host == "127.0.0.1")
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "=", with: "")
    }

    func open(_ response: Data) throws -> Data {
        try PairEnvelope.open(response, using: secret)
    }

    func rejectCredentials(in metadata: [String], declared: [String]) throws {
        let encodedKey = secret.withUnsafeBytes { Self.base64URL(Data($0)) }
        let candidates = Set([claim, encodedKey] + declared.flatMap { text in
            [text, text.trimmingCharacters(in: .whitespacesAndNewlines)]
        })
        var fields = Set(metadata)
        fields.remove("")
        let maxLength = fields.lazy.map { $0.utf8.count }.max() ?? 0
        let searchable = candidates.filter { !$0.isEmpty && $0.utf8.count <= maxLength }
        let size = fields.reduce(0) { $0 + $1.utf8.count + 1 }
        guard searchable.isEmpty || size <= (256 * 1024 * 1024) / searchable.count else {
            throw PairingError.configTooLarge
        }
        let joined = fields.joined(separator: "\0")
        for value in searchable {
            let present = value.contains("\0") ? fields.contains(where: { $0.contains(value) }) : joined.contains(value)
            if present { throw PairingError.invalidConfig }
        }
    }
}
