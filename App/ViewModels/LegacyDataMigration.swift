import CoreFoundation
import Foundation
import os
import SoleilCore

/// Soleil was called LeoRDP before it was published. The first time Soleil starts on a Mac
/// that used LeoRDP, this copies the old preferences, the data folder, unsent remote edits and
/// the iCloud device list to the new names, so devices, SSH hosts, tunnels and settings carry
/// over. Nothing is moved or deleted: LeoRDP's own copies stay as they were. Saved passwords
/// need no copy, they stay in the same keychain items.
@MainActor
enum LegacyDataMigration {
    static let oldBundleID = "local.leordp.LeoRDP"
    static let oldFolderName = "LeoRDP"
    static let newFolderName = "Soleil"
    static let doneKey = "migratedFromLeoRDP"
    /// Preference keys whose names contained the old app name.
    static let renamedKeys = ["awdlDisabledByLeoRDP": "awdlDisabledBySoleil"]
    /// Folders the app rebuilds by itself; copies would point at the old app.
    static let skippedFolders: Set<String> = ["Agent", "Dock", "SessionBundles"]

    private static let logger = Logger(subsystem: "io.github.leoing7.soleil", category: "Migration")

    static func runIfNeeded(defaults: UserDefaults = .standard,
                            oldPreferences: [String: Any]? = nil,
                            home: URL = FileManager.default.homeDirectoryForCurrentUser) {
        guard !defaults.bool(forKey: doneKey) else { return }
        copyPreferences(oldPreferences ?? readOldPreferences(), into: defaults)
        let library = home.appending(path: "Library", directoryHint: .isDirectory)
        let support = library.appending(path: "Application Support", directoryHint: .isDirectory)
        copyMissing(from: support.appending(path: oldFolderName, directoryHint: .isDirectory),
                    to: support.appending(path: newFolderName, directoryHint: .isDirectory),
                    skipping: skippedFolders)
        let caches = library.appending(path: "Caches", directoryHint: .isDirectory)
        let edits = caches.appending(path: "\(newFolderName)/Edit", directoryHint: .isDirectory)
        copyMissing(from: caches.appending(path: "\(oldFolderName)/Edit", directoryHint: .isDirectory), to: edits)
        renameUnsentMarkers(in: edits)
        if defaults.bool(forKey: ConnectionSync.enabledKey) {
            let drive = library.appending(path: "Mobile Documents/com~apple~CloudDocs", directoryHint: .isDirectory)
            copyMissing(from: drive.appending(path: oldFolderName, directoryHint: .isDirectory),
                        to: drive.appending(path: newFolderName, directoryHint: .isDirectory))
        }
        defaults.set(true, forKey: doneKey)
    }

    static func readOldPreferences() -> [String: Any] {
        let app = oldBundleID as CFString
        guard let keys = CFPreferencesCopyKeyList(app, kCFPreferencesCurrentUser, kCFPreferencesAnyHost),
              let values = CFPreferencesCopyMultiple(keys, app, kCFPreferencesCurrentUser, kCFPreferencesAnyHost)
                as? [String: Any] else { return [:] }
        return values
    }

    /// Old values fill keys this app has not stored yet; anything already set here wins.
    static func copyPreferences(_ old: [String: Any], into defaults: UserDefaults) {
        let own = Bundle.main.bundleIdentifier.flatMap { defaults.persistentDomain(forName: $0) } ?? [:]
        for (oldKey, value) in old {
            let key = renamedKeys[oldKey] ?? oldKey
            if own[key] == nil { defaults.set(value, forKey: key) }
        }
    }

    /// Unsent edits were marked `.leordp-unsent`; without the new marker the folder would be
    /// treated as finished and cleared at launch.
    static func renameUnsentMarkers(in edits: URL) {
        let fileManager = FileManager.default
        guard let folders = try? fileManager.contentsOfDirectory(at: edits, includingPropertiesForKeys: nil) else { return }
        for folder in folders {
            let old = folder.appending(path: ".leordp-unsent")
            let new = folder.appending(path: RemoteEditCache.unsentMarker)
            if fileManager.fileExists(atPath: old.path), !fileManager.fileExists(atPath: new.path) {
                try? fileManager.moveItem(at: old, to: new)
            }
        }
    }

    /// Copies regular files and folders from `source` that `destination` does not have yet,
    /// keeping their permissions. Sockets, links and other special files are left behind.
    /// A file that cannot be copied is logged and skipped; the rest still come over.
    static func copyMissing(from source: URL, to destination: URL, skipping: Set<String> = []) {
        let fileManager = FileManager.default
        guard isDirectory(source) else { return }
        let names: [String]
        do {
            if !fileManager.fileExists(atPath: destination.path) {
                let mode = (try? fileManager.attributesOfItem(atPath: source.path)[.posixPermissions]) ?? 0o700
                try fileManager.createDirectory(at: destination, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: mode])
            }
            names = try fileManager.contentsOfDirectory(atPath: source.path)
        } catch {
            logCopyFailure(source, error)
            return
        }
        for name in names where !skipping.contains(name) {
            let from = source.appending(path: name)
            let to = destination.appending(path: name)
            do {
                let type = try fileManager.attributesOfItem(atPath: from.path)[.type] as? FileAttributeType
                if type == .typeDirectory {
                    copyMissing(from: from, to: to)
                } else if type == .typeRegular, !fileManager.fileExists(atPath: to.path) {
                    try fileManager.copyItem(at: from, to: to)
                }
            } catch {
                logCopyFailure(from, error)
            }
        }
    }

    private static func logCopyFailure(_ url: URL, _ error: Error) {
        logger.error("Copying \(url.path, privacy: .private) failed: \(error.localizedDescription, privacy: .public)")
    }

    private static func isDirectory(_ url: URL) -> Bool {
        var directory: ObjCBool = false
        return FileManager.default.fileExists(atPath: url.path, isDirectory: &directory) && directory.boolValue
    }
}
