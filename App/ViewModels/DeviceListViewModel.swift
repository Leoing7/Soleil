import Foundation
import SoleilCore
import Observation

enum SidebarSection: String, Hashable, CaseIterable, Identifiable {
    /// `online` needs reachability, which the caller applies (`DeviceReachability.appearsOnline`).
    case all, recent, online

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部设备"
        case .recent: return "最近连接"
        case .online: return "在线设备"
        }
    }

    /// The content area's filter pills.
    var shortTitle: String {
        switch self {
        case .all: return "全部"
        case .recent: return "最近"
        case .online: return "在线"
        }
    }

    var symbol: String {
        switch self {
        case .all: return "square.grid.2x2"
        case .recent: return "clock"
        case .online: return "dot.radiowaves.left.and.right"
        }
    }
}

/// Saved devices: loading, filtering and persistence.
@Observable
@MainActor
final class DeviceListViewModel {
    static let recentLimit = 20

    private(set) var profiles: [ConnectionProfile] = []
    /// Shown as an alert; set when loading or saving failed.
    var storageMessage: String?
    /// True when the file came from a newer Soleil: we must not overwrite it.
    private(set) var isReadOnly = false
    /// Quick-connected devices kept in memory until the user saves them.
    private(set) var temporaryIDs: Set<UUID> = []
    /// Document launches belong to the session menu until the user chooses to save one.
    private(set) var fileSessions: [UUID: ConnectionProfile] = [:]
    /// Recent deletions, so a sync does not bring the device back.
    private var deleted: [UUID: Date] = [:]
    /// After each save, with what was written (iCloud sync).
    @ObservationIgnored var onSave: ((ConnectionLibrary) -> Void)?

    private let store: ConnectionStore?
    let sessionBundles: SessionAppBundles

    init(store: ConnectionStore? = ConnectionStore(fileURL: ConnectionStore.defaultFileURL())) {
        self.store = store
        sessionBundles = SessionAppBundles(base: (store?.fileURL ?? ConnectionStore.defaultFileURL()).deletingLastPathComponent())
    }

    /// In-memory library for SwiftUI previews.
    init(previewProfiles: [ConnectionProfile]) {
        store = nil
        sessionBundles = SessionAppBundles()
        profiles = previewProfiles
    }

    func load() {
        guard let store else { return }
        do {
            let library = try store.loadLibrary()
            profiles = library.profiles
            deleted = library.deleted
            applyCodecDefault()
        } catch let error as ConnectionStoreError {
            if case .unsupportedSchema = error { isReadOnly = true }
            storageMessage = error.errorDescription
        } catch {
            storageMessage = "读取连接配置失败：\(error.localizedDescription)"
        }
    }

    /// Once per Mac: devices on the former default codec follow the new one.
    private func applyCodecDefault() {
        let preferences = UserDefaults.standard
        guard !isReadOnly, !preferences.bool(forKey: CodecDefaultMigration.defaultsKey) else { return }
        if let moved = CodecDefaultMigration.migrated(profiles) {
            profiles = moved
            guard saveLocally() else { return }
            onSave?(snapshot)
        }
        preferences.set(true, forKey: CodecDefaultMigration.defaultsKey)
    }

    func profile(id: UUID) -> ConnectionProfile? {
        fileSessions[id] ?? profiles.first { $0.id == id }
    }

    func profiles(in section: SidebarSection, matching search: String) -> [ConnectionProfile] {
        let query = search.trimmingCharacters(in: .whitespaces)
        let matching = query.isEmpty ? profiles : profiles.filter { profile in
            let descriptions = [profile.name, profile.host, profile.username, profile.endpoint]
                + profile.routes.flatMap { [$0.name, $0.host, $0.applying(to: profile).endpoint] }
            return descriptions.contains { $0.localizedCaseInsensitiveContains(query) }
        }
        switch section {
        case .all, .online:
            return matching.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        case .recent:
            return Array(matching
                .filter { $0.lastConnectedAt != nil }
                .sorted { ($0.lastConnectedAt ?? .distantPast) > ($1.lastConnectedAt ?? .distantPast) }
                .prefix(Self.recentLimit))
        }
    }

    func count(in section: SidebarSection) -> Int {
        profiles(in: section, matching: "").count
    }

    // MARK: Mutations

    func add(_ profile: ConnectionProfile) {
        var profile = profile
        profile.modifiedAt = profile.modifiedAt ?? Date()
        profiles.append(profile)
        persist()
    }

    func update(_ profile: ConnectionProfile) {
        if fileSessions[profile.id] != nil {
            fileSessions[profile.id] = profile
            return
        }
        guard let index = profiles.firstIndex(where: { $0.id == profile.id }) else {
            return add(profile)
        }
        var profile = profile
        // Newest wins when merging backups and iCloud copies.
        if profile != profiles[index] { profile.modifiedAt = Date() }
        profiles[index] = profile
        persist()
    }

    /// Shown and connectable, but not written to disk until `keep(id:)`.
    func addTemporary(_ profile: ConnectionProfile) {
        temporaryIDs.insert(profile.id)
        profiles.append(profile)
    }

    func addFileSession(_ profile: ConnectionProfile) {
        fileSessions[profile.id] = profile
    }

    func discardFileSession(_ id: UUID) {
        fileSessions.removeValue(forKey: id)
    }

    func keep(id: UUID) {
        if let profile = fileSessions.removeValue(forKey: id) {
            add(profile)
            return
        }
        guard temporaryIDs.remove(id) != nil else { return }
        if let index = profiles.firstIndex(where: { $0.id == id }) { profiles[index].modifiedAt = Date() }
        persist()
    }

    func delete(id: UUID) {
        if fileSessions.removeValue(forKey: id) != nil { return }
        profiles.removeAll { $0.id == id }
        if temporaryIDs.remove(id) == nil { deleted[id] = Date() }
        SessionWindowMemory().forget(id)
        if persist() { Task { [sessionBundles] in await sessionBundles.remove(for: id) } }
    }

    @discardableResult
    func duplicate(id: UUID) -> ConnectionProfile? {
        guard let original = profile(id: id) else { return nil }
        var copy = original.duplicated()
        copyIcon(from: original, to: &copy)
        add(copy)
        return copy
    }

    func copyIcon(from original: ConnectionProfile, to copy: inout ConnectionProfile) {
        guard case .custom = original.dockIcon else { return }
        guard canSave, let artwork = sessionBundles.icons.load(for: original),
              (try? sessionBundles.icons.save(artwork, for: copy.id)) != nil else {
            copy.dockIcon = .automatic
            return
        }
        copy.dockIcon = .custom(for: copy.id)
    }

    func markConnected(id: UUID, at date: Date = Date()) {
        guard let index = profiles.firstIndex(where: { $0.id == id }) else { return }
        profiles[index].lastConnectedAt = date
        persist()
    }

    @discardableResult
    private func persist() -> Bool {
        guard saveLocally() else { return false }
        onSave?(snapshot)
        return true
    }

    @discardableResult
    private func saveLocally() -> Bool {
        guard let store, !isReadOnly else { return false }
        do {
            try store.save(snapshot)
            return true
        } catch {
            storageMessage = "保存连接配置失败：\(error.localizedDescription)"
            return false
        }
    }

    // MARK: I: sync and import

    /// The saved devices and recent deletions, without temporary devices.
    var snapshot: ConnectionLibrary {
        ConnectionLibrary(profiles: profiles.filter { !temporaryIDs.contains($0.id) }, deleted: deleted)
    }

    var canSave: Bool { store != nil && !isReadOnly }

    /// Takes in another Mac's copy (newest wins per device). True when something changed here.
    @discardableResult
    func merge(_ other: ConnectionLibrary) -> Bool {
        guard canSave else { return false }
        let current = snapshot
        let merged = current.merged(with: other)
        guard merged != current else { return false }
        profiles = merged.profiles + profiles.filter { temporaryIDs.contains($0.id) }
        deleted = merged.deleted
        if saveLocally() {
            let remaining = Set(merged.profiles.map(\.id))
            for profile in current.profiles where !remaining.contains(profile.id) {
                Task { [sessionBundles] in await sessionBundles.remove(for: profile.id) }
            }
            clearReplacedIcons(previous: current.profiles)
        }
        return true
    }

    private func clearReplacedIcons(previous: [ConnectionProfile]) {
        for old in previous where old.dockIcon == .custom(for: old.id) {
            if let new = profile(id: old.id), new.dockIcon != old.dockIcon {
                try? sessionBundles.icons.remove(for: old.id)
            }
        }
    }

    /// Devices from a backup or a `.rdp` file: new ones are added, the others replace the
    /// device with the same ID. Marked as just changed so they win the next sync.
    func applyImport(_ imported: [ConnectionProfile]) {
        guard !imported.isEmpty else { return }
        let previous = profiles
        let now = Date()
        for var profile in imported {
            profile.modifiedAt = now
            deleted[profile.id] = nil
            if let index = profiles.firstIndex(where: { $0.id == profile.id }) {
                profiles[index] = profile
            } else {
                profiles.append(profile)
            }
        }
        if persist() { clearReplacedIcons(previous: previous) }
    }
}
