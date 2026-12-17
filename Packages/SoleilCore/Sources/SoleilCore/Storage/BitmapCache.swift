import Darwin
import Foundation

/// Per-device engine cache. Files can contain pixels from a remote session.
public struct BitmapCache: Sendable {
    public static let defaultDirectory = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Caches/Soleil/BitmapCache", isDirectory: true)

    public let directory: URL

    public init(directory: URL = Self.defaultDirectory) {
        self.directory = directory
    }

    public func file(for profileID: UUID) -> URL {
        directory.appendingPathComponent(profileID.uuidString).appendingPathExtension("bcd")
    }

    public func prepare(for profileID: UUID) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(directory.path, &info) == 0,
              info.st_mode & S_IFMT == S_IFDIR, info.st_uid == geteuid(),
              info.st_mode & 0o077 == 0 else { throw CocoaError(.fileWriteNoPermission) }

        let target = file(for: profileID)
        if lstat(target.path, &info) == 0 {
            guard info.st_mode & S_IFMT == S_IFREG, info.st_uid == geteuid(), info.st_nlink == 1 else {
                throw CocoaError(.fileWriteNoPermission)
            }
        } else if errno != ENOENT {
            throw CocoaError(.fileWriteNoPermission)
        }
        return target
    }

    public func size() throws -> Int64 {
        try managedFiles().reduce(into: 0) { total, file in
            let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            if values.isRegularFile == true { total += Int64(values.fileSize ?? 0) }
        }
    }

    public func remove(for profileID: UUID) throws {
        guard try directoryExists() else { return }
        try remove(file(for: profileID))
    }

    public func clear(keeping profileIDs: Set<UUID> = []) throws {
        let keep = Set(profileIDs.map { file(for: $0).lastPathComponent })
        for file in try managedFiles() where !keep.contains(file.lastPathComponent) {
            try remove(file)
        }
    }

    private func directoryExists() throws -> Bool {
        var info = stat()
        if lstat(directory.path, &info) != 0 {
            if errno == ENOENT { return false }
            throw CocoaError(.fileReadNoPermission)
        }
        guard info.st_mode & S_IFMT == S_IFDIR, info.st_uid == geteuid(),
              info.st_mode & 0o077 == 0 else { throw CocoaError(.fileReadNoPermission) }
        return true
    }

    private func managedFiles() throws -> [URL] {
        guard try directoryExists() else { return [] }
        return try FileManager.default.contentsOfDirectory(at: directory,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey]).filter { file in
                file.pathExtension == "bcd"
                    && UUID(uuidString: file.deletingPathExtension().lastPathComponent) != nil
                    && (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
            }
    }

    private func remove(_ file: URL) throws {
        // unlink cannot recursively remove a directory, and never dereferences a symbolic link.
        if unlink(file.path) != 0, errno != ENOENT {
            throw CocoaError(.fileWriteNoPermission)
        }
    }
}
