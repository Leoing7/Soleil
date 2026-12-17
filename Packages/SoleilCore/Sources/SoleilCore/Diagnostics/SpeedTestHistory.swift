import Foundation

public struct SpeedTestHistoryRecord: Codable, Equatable, Sendable, Identifiable {
    public enum Kind: String, Codable, Sendable { case manual, quick }

    public let id: UUID
    public let profileID: UUID
    public let routeID: UUID?
    public let measuredAt: Date
    public let kind: Kind
    public let measurement: ConnectionSpeedMeasurement

    public init(id: UUID = UUID(), profileID: UUID, routeID: UUID?, measuredAt: Date = Date(),
                kind: Kind = .manual, measurement: ConnectionSpeedMeasurement) {
        self.id = id
        self.profileID = profileID
        self.routeID = routeID
        self.measuredAt = measuredAt
        self.kind = kind
        self.measurement = measurement
    }
}

extension MetricsStore {
    private var speedTestDirectory: URL { directory.appendingPathComponent("SpeedTests", isDirectory: true) }

    public func recordSpeedTest(_ record: SpeedTestHistoryRecord, maximumAge: TimeInterval = 30 * 86400) throws {
        let files = FileManager.default
        try files.createDirectory(at: speedTestDirectory, withIntermediateDirectories: true,
                                  attributes: [.posixPermissions: 0o700])
        let url = speedTestURL(record.profileID)
        let older = speedTests(for: record.profileID, now: record.measuredAt, maximumAge: maximumAge)
        try writeSpeedTests([record] + older.filter { $0.id != record.id }.prefix(99), to: url)
    }

    public func speedTests(for profileID: UUID, routeID: UUID? = nil, now: Date = Date(),
                           maximumAge: TimeInterval = 30 * 86400) -> [SpeedTestHistoryRecord] {
        existingSpeedTests(at: speedTestURL(profileID)).filter {
            $0.profileID == profileID && (routeID == nil || routeID == $0.routeID) &&
                $0.measuredAt >= now.addingTimeInterval(-maximumAge)
        }.sorted { $0.measuredAt > $1.measuredAt }
    }

    func pruneSpeedTests(now: Date, maximumAge: TimeInterval) {
        let files = FileManager.default
        guard let entries = try? files.contentsOfDirectory(at: speedTestDirectory, includingPropertiesForKeys: nil)
        else { return }
        for entry in entries where entry.pathExtension == "json" {
            guard let id = UUID(uuidString: entry.deletingPathExtension().lastPathComponent) else { continue }
            let older = existingSpeedTests(at: entry)
            let retained = older.filter { $0.profileID == id && $0.measuredAt >= now.addingTimeInterval(-maximumAge) }
            if retained.count == older.count { continue }
            if retained.isEmpty {
                try? files.removeItem(at: entry)
            } else {
                try? writeSpeedTests(retained, to: entry)
            }
        }
    }

    private func speedTestURL(_ id: UUID) -> URL {
        speedTestDirectory.appendingPathComponent(id.uuidString).appendingPathExtension("json")
    }

    private func existingSpeedTests(at url: URL) -> [SpeedTestHistoryRecord] {
        let properties = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard properties?.isRegularFile == true, properties?.isSymbolicLink != true, (properties?.fileSize ?? 0) <= 128 * 1024,
              let data = try? Data(contentsOf: url) else { return [] }
        return (try? JSONDecoder().decode([SpeedTestHistoryRecord].self, from: data)) ?? []
    }

    private func writeSpeedTests(_ records: [SpeedTestHistoryRecord], to url: URL) throws {
        try JSONEncoder().encode(records).write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
}
