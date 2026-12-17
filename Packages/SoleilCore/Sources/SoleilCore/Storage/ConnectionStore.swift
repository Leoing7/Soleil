import Foundation

public enum ConnectionStoreError: Error, Equatable, LocalizedError {
    /// The file was written by a newer Soleil; it is left untouched.
    case unsupportedSchema(found: Int, supported: Int)
    /// The file could not be decoded; it was moved aside to `backupURL`.
    case corrupt(backupURL: URL)

    public var errorDescription: String? {
        switch self {
        case let .unsupportedSchema(found, supported):
            return "连接配置文件来自更新版本的 Soleil（格式版本 \(found)，当前支持 \(supported)）。为避免覆盖，本次不会保存修改。"
        case let .corrupt(backupURL):
            return "连接配置文件已损坏，已备份到 \(backupURL.lastPathComponent)，本次从空列表开始。"
        }
    }
}

/// Reads and atomically writes `connections.json`. Passwords are never part of the file.
public struct ConnectionStore: Sendable {
    public static let schemaVersion = 1

    public let fileURL: URL

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    /// `~/Library/Application Support/Soleil/connections.json`
    public static func defaultFileURL() -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("Soleil", isDirectory: true).appendingPathComponent("connections.json")
    }

    struct FileContents: Codable {
        var schemaVersion: Int
        var connections: [ConnectionProfile]
        /// Deleted connections, so a sync does not bring them back.
        var deleted: [ConnectionLibrary.Tombstone]?
    }

    struct VersionProbe: Decodable {
        var schemaVersion: Int?
    }

    /// Returns an empty list when the file does not exist yet.
    public func load() throws -> [ConnectionProfile] {
        guard FileManager.default.fileExists(atPath: fileURL.path) else { return [] }
        let data = try Data(contentsOf: fileURL)

        if let probe = try? Self.decoder.decode(VersionProbe.self, from: data),
           let version = probe.schemaVersion, version > Self.schemaVersion {
            throw ConnectionStoreError.unsupportedSchema(found: version, supported: Self.schemaVersion)
        }

        do {
            return try Self.decoder.decode(FileContents.self, from: data).connections
        } catch {
            let backup = try moveAside()
            throw ConnectionStoreError.corrupt(backupURL: backup)
        }
    }

    public func save(_ profiles: [ConnectionProfile]) throws {
        let directory = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let data = try Self.encoder.encode(FileContents(schemaVersion: Self.schemaVersion, connections: profiles))
        try data.write(to: fileURL, options: [.atomic])
    }

    private func moveAside() throws -> URL {
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        let backup = fileURL.deletingLastPathComponent()
            .appendingPathComponent("connections.corrupt-\(stamp).json")
        try FileManager.default.moveItem(at: fileURL, to: backup)
        return backup
    }

    /// ISO 8601 with milliseconds; older files without fractional seconds still decode.
    static let fractionalDates = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    static let wholeSecondDates = Date.ISO8601FormatStyle()

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(fractionalDates.format(date))
        }
        return encoder
    }()

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let text = try container.decode(String.self)
            if let date = try? fractionalDates.parse(text) {
                return date
            }
            if let date = try? wholeSecondDates.parse(text) {
                return date
            }
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "无效日期：\(text)")
        }
        return decoder
    }()
}
