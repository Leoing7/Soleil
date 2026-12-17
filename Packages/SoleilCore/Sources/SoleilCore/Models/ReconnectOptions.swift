import Foundation

public struct ReconnectOptions: Codable, Hashable, Sendable {
    public static let defaultMaxRetries = 8
    public static let retryRange = 1...1000

    public var enabled: Bool
    public var maxRetries: Int

    public init(enabled: Bool = true, maxRetries: Int = Self.defaultMaxRetries) {
        self.enabled = enabled
        self.maxRetries = maxRetries
    }

    enum CodingKeys: String, CodingKey { case enabled, maxRetries }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(enabled: try values.decodeIfPresent(Bool.self, forKey: .enabled) ?? true,
                  maxRetries: try values.decodeIfPresent(Int.self, forKey: .maxRetries) ?? Self.defaultMaxRetries)
    }
}
