import Foundation

public struct Route: Codable, Hashable, Sendable, Identifiable {
    public enum Mode: String, Codable, CaseIterable, Hashable, Sendable {
        case direct, sshTunnel

        public var title: String {
            switch self {
            case .direct: return "直连"
            case .sshTunnel: return "SSH 隧道"
            }
        }
    }

    public var id: UUID
    public var name: String
    public var mode: Mode
    public var host: String
    public var port: Int
    public var enabled: Bool
    public var quality: RouteQualityOverrides
    public var qualityPreset: QualityPreset
    /// An SSH tool tunnel (`-L`) this route goes through: Soleil starts it first; host and port are
    /// its local end.
    public var toolTunnel: UUID?

    public init(id: UUID = UUID(), name: String = "", mode: Mode = .direct, host: String = "",
                port: Int = ConnectionProfile.defaultPort, enabled: Bool = true,
                quality: RouteQualityOverrides = RouteQualityOverrides(), qualityPreset: QualityPreset = .balanced) {
        self.id = id
        self.name = name
        self.mode = mode
        self.host = host
        self.port = port
        self.enabled = enabled
        self.quality = quality
        self.qualityPreset = qualityPreset
    }

    enum CodingKeys: String, CodingKey { case id, name, mode, host, port, enabled, quality, qualityPreset, toolTunnel }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(id: try fields.decodeIfPresent(UUID.self, forKey: .id) ?? UUID(),
                  name: try fields.decodeIfPresent(String.self, forKey: .name) ?? "",
                  mode: (try? fields.decodeIfPresent(Mode.self, forKey: .mode)) ?? .direct,
                  host: try fields.decodeIfPresent(String.self, forKey: .host) ?? "",
                  port: try fields.decodeIfPresent(Int.self, forKey: .port) ?? ConnectionProfile.defaultPort,
                  enabled: try fields.decodeIfPresent(Bool.self, forKey: .enabled) ?? true,
                  quality: try fields.decodeIfPresent(RouteQualityOverrides.self, forKey: .quality) ?? RouteQualityOverrides(),
                  qualityPreset: (try? fields.decodeIfPresent(QualityPreset.self, forKey: .qualityPreset)) ?? .balanced)
        toolTunnel = try? fields.decodeIfPresent(UUID.self, forKey: .toolTunnel)
    }

    /// Resolves this route without changing the saved profile or its credential identity.
    public func applying(to profile: ConnectionProfile) -> ConnectionProfile {
        var resolved = profile
        resolved.host = host
        resolved.port = port
        resolved.tunnel.enabled = mode == .sshTunnel
        quality.apply(to: &resolved)
        resolved.qualityPreset = qualityPreset
        return resolved
    }
}
