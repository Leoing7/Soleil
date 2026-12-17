import Foundation

/// Files copied with the pasteboard, packed for the SSH clipboard as one tar archive
/// (`/usr/bin/tar`, bsdtar on both Macs, so extended attributes come along).
public enum ClipboardArchive {
    public enum Failure: Error, Equatable {
        case tooLarge, failed
    }

    /// Packs `items` (files or folders) under their own names; a copied link goes as what it
    /// points to, as the other direction does (`tar -H`). Two items with one name keep the first.
    /// Fails with `tooLarge` past `limit` bytes, before reading when the sizes say so.
    public static func pack(_ items: [URL], limit: Int = SSHClipboard.fileLimit) async throws(Failure) -> Data {
        var names = Set<String>()
        var arguments = ["-c", "-H", "-f", "-"]
        var size: Int64 = 0
        for item in items where item.isFileURL {
            let name = item.lastPathComponent
            // A whole volume ("/") has no name to pack it under.
            guard !name.isEmpty, name != "/", names.insert(name).inserted else { continue }
            size += allocatedSize(item.resolvingSymlinksInPath(), stoppingAfter: Int64(limit) - size)
            guard size <= Int64(limit) else { throw .tooLarge }
            arguments += ["-C", item.deletingLastPathComponent().path, "./" + name]
        }
        guard !names.isEmpty else { throw .failed }
        return try await tar(arguments, input: nil, limit: limit)
    }

    /// Unpacks `archive` into `folder` and returns the items at its top, by name. bsdtar refuses
    /// `..`, absolute paths and writing through links it made itself.
    public static func unpack(_ archive: Data, into folder: URL) async throws(Failure) -> [URL] {
        _ = try await tar(["-xf", "-", "-C", folder.path], input: archive, limit: 64 * 1024)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        guard !names.isEmpty else { throw .failed }
        return names.sorted().map { folder.appendingPathComponent($0) }
    }

    /// A new private folder under `base` (0700); folders older than 12 hours there are removed.
    public static func freshFolder(in base: URL, now: Date = Date()) throws -> URL {
        let manager = FileManager.default
        try manager.createDirectory(at: base, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700])
        try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: base.path)
        let old = (try? manager.contentsOfDirectory(at: base, includingPropertiesForKeys: [.creationDateKey])) ?? []
        for item in old {
            let created = (try? item.resourceValues(forKeys: [.creationDateKey]))?.creationDate ?? now
            if now.timeIntervalSince(created) > 12 * 3600 { try? manager.removeItem(at: item) }
        }
        let folder = base.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: false,
                                    attributes: [.posixPermissions: 0o700])
        return folder
    }

    /// The bytes an item takes, walking folders without following links; the walk stops once
    /// the total passes `budget`.
    static func allocatedSize(_ item: URL, stoppingAfter budget: Int64 = .max) -> Int64 {
        let keys: [URLResourceKey] = [.fileSizeKey, .isSymbolicLinkKey]
        func size(_ url: URL) -> Int64 {
            Int64((try? url.resourceValues(forKeys: Set(keys)))?.fileSize ?? 0)
        }
        var total = size(item)
        if let walk = FileManager.default.enumerator(at: item, includingPropertiesForKeys: keys) {
            for case let url as URL in walk {
                total += size(url)
                if total > budget { break }
            }
        }
        return total
    }

    /// Marks unpacked items and everything inside them as downloaded (quarantine).
    public static func markDownloaded(_ items: [URL]) {
        for item in items {
            SFTPClient.markDownloaded(item)
            guard let walk = FileManager.default.enumerator(at: item, includingPropertiesForKeys: nil) else { continue }
            for case let url as URL in walk { SFTPClient.markDownloaded(url) }
        }
    }

    private static func tar(_ arguments: [String], input: Data?, limit: Int) async throws(Failure) -> Data {
        let result: Result<Data, Failure> = await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(returning: runTar(arguments, input: input, limit: limit))
            }
        }
        return try result.get()
    }

    private static func runTar(_ arguments: [String], input: Data?, limit: Int) -> Result<Data, Failure> {
        SDLFreeRDPEngine.ignoreSIGPIPE()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
        process.arguments = arguments
        process.environment = ["PATH": "/usr/bin:/bin", "LC_ALL": "en_US.UTF-8"]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let feed = input.map { _ in Pipe() }
        process.standardInput = feed ?? FileHandle.nullDevice
        do { try process.run() } catch { return .failure(.failed) }
        if let feed, let input {
            DispatchQueue.global(qos: .userInitiated).async {
                try? feed.fileHandleForWriting.write(contentsOf: input)
                try? feed.fileHandleForWriting.close()
            }
        }
        var data = Data()
        var overflow = false
        while true {
            let chunk = output.fileHandleForReading.availableData
            if chunk.isEmpty { break }
            data.append(chunk)
            if data.count > limit {
                overflow = true
                process.terminate()
                break
            }
        }
        process.waitUntilExit()
        if overflow { return .failure(.tooLarge) }
        return process.terminationStatus == 0 ? .success(data) : .failure(.failed)
    }
}
