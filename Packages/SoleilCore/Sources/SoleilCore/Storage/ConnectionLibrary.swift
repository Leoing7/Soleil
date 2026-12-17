import Foundation

/// The contents of `connections.json`: the connections plus recent deletions.
public struct ConnectionLibrary: Equatable, Sendable {
    public struct Tombstone: Codable, Hashable, Sendable {
        public var id: UUID
        public var deletedAt: Date

        public init(id: UUID, deletedAt: Date) {
            self.id = id
            self.deletedAt = deletedAt
        }
    }

    /// Deletions older than this are forgotten.
    public static let tombstoneLifetime: TimeInterval = 180 * 86400

    public var profiles: [ConnectionProfile]
    public var deleted: [UUID: Date]

    public init(profiles: [ConnectionProfile] = [], deleted: [UUID: Date] = [:]) {
        self.profiles = profiles
        self.deleted = deleted
    }

    /// Two copies of the library (this Mac's and iCloud's, or a conflict version): per
    /// connection the newer `modifiedAt` wins (`self` on a tie), `lastConnectedAt` is the
    /// later one, and a deletion wins over a copy that is not newer than it.
    public func merged(with other: ConnectionLibrary, now: Date = Date()) -> ConnectionLibrary {
        var deleted = self.deleted
        for (id, date) in other.deleted { deleted[id] = max(deleted[id] ?? .distantPast, date) }
        let theirs = Dictionary(other.profiles.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var seen = Set<UUID>()
        var profiles: [ConnectionProfile] = []
        for profile in self.profiles + other.profiles where seen.insert(profile.id).inserted {
            let mine = self.profiles.first { $0.id == profile.id }
            let other = theirs[profile.id]
            var winner: ConnectionProfile
            if let mine, let other {
                winner = (other.modifiedAt ?? .distantPast) > (mine.modifiedAt ?? .distantPast) ? other : mine
                winner.lastConnectedAt = [mine.lastConnectedAt, other.lastConnectedAt].compactMap { $0 }.max()
            } else {
                winner = profile
            }
            if let deletedAt = deleted[profile.id] {
                if deletedAt >= (winner.modifiedAt ?? .distantPast) { continue }
                deleted[profile.id] = nil
            }
            profiles.append(winner)
        }
        deleted = deleted.filter { now.timeIntervalSince($0.value) < Self.tombstoneLifetime }
        return ConnectionLibrary(profiles: profiles, deleted: deleted)
    }

    // MARK: Backups

    /// What importing a backup would do.
    public struct ImportPlan: Equatable, Sendable {
        /// IDs not in the library.
        public var added: [ConnectionProfile] = []
        /// Same ID and the same settings.
        public var unchanged: [ConnectionProfile] = []
        /// Same ID, different settings: asked one by one.
        public var conflicts: [Conflict] = []
    }

    public struct Conflict: Equatable, Sendable {
        public var current: ConnectionProfile
        public var incoming: ConnectionProfile
    }

    public enum Resolution: Sendable {
        case keepCurrent, useIncoming, keepBoth
    }

    public static func importPlan(current: [ConnectionProfile], incoming: [ConnectionProfile]) -> ImportPlan {
        var plan = ImportPlan()
        var seen = Set<UUID>()
        for profile in incoming where seen.insert(profile.id).inserted {
            guard let existing = current.first(where: { $0.id == profile.id }) else {
                plan.added.append(profile)
                continue
            }
            if sameSettings(existing, profile) {
                plan.unchanged.append(profile)
            } else {
                plan.conflicts.append(Conflict(current: existing, incoming: profile))
            }
        }
        return plan
    }

    /// Equal apart from the timestamps that change without the user editing anything.
    public static func sameSettings(_ a: ConnectionProfile, _ b: ConnectionProfile) -> Bool {
        var a = a, b = b
        a.lastConnectedAt = nil
        b.lastConnectedAt = nil
        a.modifiedAt = nil
        b.modifiedAt = nil
        return a == b
    }

    /// A conflicting connection imported next to the current one.
    public static func copy(of incoming: ConnectionProfile, now: Date = Date()) -> ConnectionProfile {
        var copy = incoming
        copy.id = UUID()
        if case .custom = copy.dockIcon { copy.dockIcon = .custom(for: copy.id) }
        copy.name = incoming.name + "（导入）"
        copy.modifiedAt = now
        return copy
    }

    // MARK: Encoding

    /// The `connections.json` format; a backup is the same file without deletions.
    public static func decode(_ data: Data) throws -> ConnectionLibrary {
        if let probe = try? ConnectionStore.decoder.decode(ConnectionStore.VersionProbe.self, from: data),
           let version = probe.schemaVersion, version > ConnectionStore.schemaVersion {
            throw ConnectionStoreError.unsupportedSchema(found: version, supported: ConnectionStore.schemaVersion)
        }
        let contents = try ConnectionStore.decoder.decode(ConnectionStore.FileContents.self, from: data)
        var deleted: [UUID: Date] = [:]
        for tombstone in contents.deleted ?? [] {
            deleted[tombstone.id] = max(deleted[tombstone.id] ?? .distantPast, tombstone.deletedAt)
        }
        return ConnectionLibrary(profiles: contents.connections, deleted: deleted)
    }

    public func encoded(includingDeletions: Bool = true) throws -> Data {
        let tombstones = deleted.map { Tombstone(id: $0.key, deletedAt: $0.value) }
            .sorted { $0.deletedAt < $1.deletedAt }
        return try ConnectionStore.encoder.encode(ConnectionStore.FileContents(
            schemaVersion: ConnectionStore.schemaVersion, connections: profiles,
            deleted: includingDeletions && !tombstones.isEmpty ? tombstones : nil))
    }
}

extension ConnectionStore {
    /// Like `load()`, with the recorded deletions.
    public func loadLibrary() throws -> ConnectionLibrary {
        guard FileManager.default.fileExists(atPath: fileURL.path) else { return ConnectionLibrary() }
        let deleted = (try? ConnectionLibrary.decode(Data(contentsOf: fileURL)).deleted) ?? [:]
        return ConnectionLibrary(profiles: try load(), deleted: deleted)
    }

    public func save(_ library: ConnectionLibrary) throws {
        try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        try library.encoded().write(to: fileURL, options: [.atomic])
    }
}
