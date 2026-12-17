import CryptoKit
import Darwin
import Foundation

/// What a remote file looked like when Soleil last downloaded or uploaded it: its attributes
/// and the SHA-256 of the bytes the editor got (or that were sent), so a change that keeps the
/// size and the second of the modification time is still caught.
public struct RemoteEditBaseline: Equatable, Sendable {
    public var size: UInt64?
    public var modified: UInt32?
    public var sha256: Data?

    public init(_ attributes: SFTPAttributes, sha256: Data? = nil) {
        size = attributes.size
        modified = attributes.modificationTime
        self.sha256 = sha256
    }

    public func matches(_ attributes: SFTPAttributes) -> Bool {
        size == attributes.size && modified == attributes.modificationTime
    }
}

public enum RemoteEditError: Error, Equatable, LocalizedError {
    /// The remote file changed or disappeared since it was opened, or could not be checked.
    case changedOnServer
    /// The server cannot rename over an existing file (no `posix-rename@openssh.com`), so
    /// replacing the original would leave a moment with no file at its path.
    case noSafeReplace

    public var errorDescription: String? {
        switch self {
        case .changedOnServer: return "远程文件在编辑期间被改过或删除了"
        case .noSafeReplace: return "这台服务器不能安全地替换已有文件"
        }
    }
}

/// SHA-256 of a local file, read in 1 MiB blocks.
public func sha256OfFile(_ url: URL) throws -> Data {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while let block = try handle.read(upToCount: 1 << 20), !block.isEmpty {
        hasher.update(data: block)
    }
    return Data(hasher.finalize())
}

extension SFTPClient {
    public static let posixRenameExtension = "posix-rename@openssh.com"

    /// Renames over an existing file; plain SFTP rename refuses an existing target.
    public func posixRename(_ oldPath: String, to newPath: String) async throws {
        try ok(try await request(.extended) {
            $0.string(Self.posixRenameExtension)
            $0.string(oldPath)
            $0.string(newPath)
        })
    }

    public func setAttributes(path: String, _ attributes: SFTPAttributes) async throws {
        try ok(try await request(.setstat) {
            $0.string(path)
            $0.attributes(attributes)
        })
    }

    /// SHA-256 of a remote file, streamed over this connection.
    public func sha256(of remotePath: String) async throws -> Data {
        let size = try await stat(remotePath).size ?? 0
        let handle = try await open(remotePath, flags: .read)
        var hasher = SHA256()
        var next: UInt64 = 0
        var pending: [UInt64: Data] = [:]
        do {
            // Blocks arrive in any order; hash them in file order.
            try await readPipelined(handle, from: 0, expectedSize: size, meter: TransferMeter()) { offset, data in
                pending[offset] = data
                while let block = pending.removeValue(forKey: next) {
                    hasher.update(data: block)
                    next += UInt64(block.count)
                }
            }
        } catch {
            await uncancelled { try? await self.closeHandle(handle) }
            throw error
        }
        try? await closeHandle(handle)
        guard pending.isEmpty else { throw RemoteEditError.changedOnServer }
        return Data(hasher.finalize())
    }

    /// Whether the remote file still holds what `expected` describes. A different size settles it
    /// without reading; otherwise the content is compared (a touched but unchanged file matches).
    func stillMatches(_ remotePath: String, current: SFTPAttributes, expected: RemoteEditBaseline) async -> Bool {
        guard let sha = expected.sha256 else { return expected.matches(current) }
        if let size = expected.size, let now = current.size, size != now { return false }
        guard let remote = try? await sha256(of: remotePath) else { return false }
        return remote == sha
    }

    /// Puts `local` at `remotePath`: a part file next to it first, then an atomic rename over the
    /// original (`posix-rename@openssh.com`), keeping its permissions. With `expected`, throws
    /// `.changedOnServer` when the remote file no longer holds that content (or cannot be read).
    /// When the original exists and the server has no atomic rename, throws `.noSafeReplace`
    /// before touching anything: the original is never removed first. Returns the new attributes.
    public func replaceFile(_ remotePath: String, with local: URL,
                            expected: RemoteEditBaseline?) async throws -> SFTPAttributes {
        try await replaceFile(remotePath, with: local, expected: expected,
                              safeReplace: extensions.contains(Self.posixRenameExtension))
    }

    func replaceFile(_ remotePath: String, with local: URL, expected: RemoteEditBaseline?,
                     safeReplace: Bool) async throws -> SFTPAttributes {
        let current = try? await stat(remotePath)
        if let expected {
            guard let current, await stillMatches(remotePath, current: current, expected: expected) else {
                throw RemoteEditError.changedOnServer
            }
        }
        if current != nil && !safeReplace { throw RemoteEditError.noSafeReplace }
        let part = try await uploadPart(local, next: remotePath)
        do {
            if let permissions = current?.permissions {
                try? await setAttributes(path: part, SFTPAttributes(permissions: permissions & 0o7777))
            }
            if current != nil {
                try await posixRename(part, to: remotePath)
            } else {
                // Plain rename refuses an existing target: never replaces a file created meanwhile.
                try await rename(part, to: remotePath)
            }
        } catch {
            await uncancelled { try? await self.removeFile(part) }
            throw error
        }
        return try await stat(remotePath)
    }

    /// "另存为副本": puts `local` in `directory` as `name (2)`, `name (3)`, … under a name that
    /// is free at the moment of the rename. The plain SFTP rename refuses an existing target, so a
    /// copy made meanwhile by someone else is never overwritten; the next free name is tried.
    /// Returns the path and its attributes.
    public func createCopy(of local: URL, in directory: String, name: String,
                           beforeClaim: (@Sendable (String) async -> Void)? = nil) async throws
        -> (path: String, attributes: SFTPAttributes) {
        let part = try await uploadPart(local, next: RemotePath.join(directory, name))
        do {
            for _ in 0..<50 {
                let candidate = try await freePath(in: directory, name: name)
                await beforeClaim?(candidate)
                do {
                    try await rename(part, to: candidate)
                    return (candidate, try await stat(candidate))
                } catch let error as SFTPError {
                    // Taken between the check and the rename: try the next free name.
                    guard case .server = error, try await exists(candidate) else { throw error }
                }
            }
            throw RemoteEditError.changedOnServer
        } catch {
            await uncancelled { try? await self.removeFile(part) }
            throw error
        }
    }

    /// Uploads `local` to a hidden part file next to `path` and returns the part's path.
    private func uploadPart(_ local: URL, next path: String) async throws -> String {
        let part = RemotePath.join(RemotePath.parent(of: path),
                                   TransferResume.partName(RemotePath.lastComponent(path), token: Self.partToken()))
        let size = (try? FileManager.default.attributesOfItem(atPath: local.path)[.size] as? NSNumber)?.uint64Value ?? 0
        do {
            try await uploadFile(local, size: size, modified: nil, to: part, meter: TransferMeter(), resume: nil,
                                 key: "", reuse: false)
        } catch {
            await uncancelled { try? await self.removeFile(part) }
            throw error
        }
        return part
    }
}

/// The local edit cache (`~/Library/Caches/Soleil/Edit/<uuid>/`). A folder whose file has
/// changes not on the server carries a marker, so a crash or a failed move never loses them:
/// at the next launch such files go to the recovery folder, and stay where they are when that
/// fails; only folders without the marker are deleted.
public enum RemoteEditCache {
    public static let unsentMarker = ".soleil-unsent"

    public static func setUnsent(_ unsent: Bool, folder: URL) {
        let marker = folder.appendingPathComponent(unsentMarker)
        if unsent {
            if !FileManager.default.fileExists(atPath: marker.path) {
                FileManager.default.createFile(atPath: marker.path, contents: nil,
                                               attributes: [.posixPermissions: 0o600])
            }
        } else {
            try? FileManager.default.removeItem(at: marker)
        }
    }

    /// Moves `file` into `destination` under a free name; nil when it could not be moved.
    public static func move(_ file: URL, into destination: URL) -> URL? {
        try? FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
        let target = TransferPlan.freeLocalURL(in: destination, name: file.lastPathComponent)
        return (try? FileManager.default.moveItem(at: file, to: target)) != nil ? target : nil
    }

    /// Run at launch, when nothing is being edited. Returns the files moved to `destination`.
    @discardableResult
    public static func recoverLeftovers(in cache: URL, to destination: URL) -> [URL] {
        let fm = FileManager.default
        guard let folders = try? fm.contentsOfDirectory(at: cache, includingPropertiesForKeys: nil) else { return [] }
        var recovered: [URL] = []
        for folder in folders {
            let marked = fm.fileExists(atPath: folder.appendingPathComponent(unsentMarker).path)
            if marked {
                let files = ((try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [])
                    .filter { !$0.lastPathComponent.hasPrefix(".") }
                var left = false
                for file in files {
                    if let moved = move(file, into: destination) { recovered.append(moved) } else { left = true }
                }
                if left { continue }
            }
            try? fm.removeItem(at: folder)
        }
        return recovered
    }
}
