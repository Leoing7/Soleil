import Darwin
import Foundation

/// Per-device JSON files under `~/Library/Application Support/Soleil/<folder>/<uuid>.json`
/// (host info for offline display, server tuning backups). Files are 0600 in a 0700 folder.
public struct RemoteHostStore: Sendable {
    public let directory: URL

    public init(folder: String, base: URL? = nil) {
        let root = base ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Soleil", isDirectory: true)
        directory = root.appendingPathComponent(folder, isDirectory: true)
    }

    public static let hostInfo = RemoteHostStore(folder: "host-info")
    public static let serverTuning = RemoteHostStore(folder: "server-tuning")

    public func url(for id: UUID) -> URL {
        directory.appendingPathComponent(id.uuidString + ".json")
    }

    public func load<Value: Decodable>(_ type: Value.Type, for id: UUID) -> Value? {
        guard let data = try? Data(contentsOf: url(for: id)) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(type, from: data)
    }

    public func save<Value: Encodable>(_ value: Value, for id: UUID) throws {
        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700])
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(value)
        let target = url(for: id)
        let temporary = directory.appendingPathComponent(".\(id.uuidString).\(UUID().uuidString).tmp")
        guard manager.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        // rename(2) replaces the old file atomically, keeping 0600.
        guard Darwin.rename(temporary.path, target.path) == 0 else {
            let code = errno
            try? manager.removeItem(at: temporary)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
    }

    public func remove(for id: UUID) {
        try? FileManager.default.removeItem(at: url(for: id))
    }
}

/// The host info cache entry: what the SSH server named in `server` said last time.
public struct CachedHostInfo: Codable, Equatable, Sendable {
    public var server: String
    public var info: HostInfo

    public init(server: String, info: HostInfo) {
        self.server = server
        self.info = info
    }
}
