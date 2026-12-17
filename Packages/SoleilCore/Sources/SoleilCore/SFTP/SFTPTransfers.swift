import Darwin
import Foundation

public enum TransferError: Error, Equatable, LocalizedError {
    /// Not a regular file or folder (a socket, device, …).
    case unsupportedItem(String)
    case localWriteFailed(String)

    public var errorDescription: String? {
        switch self {
        case .unsupportedItem(let name): return "“\(name)”不是普通文件或文件夹"
        case .localWriteFailed(let reason): return "无法写入本机文件：\(reason)"
        }
    }
}

extension SFTPClient {
    // MARK: Browsing

    /// A folder's entries with safe names; symlinks are resolved so folders behind them can be opened.
    public func files(in directory: String) async throws -> [RemoteFile] {
        var files = try await listDirectory(directory)
            .filter { RemotePath.isSafeName($0.filename) }
            .map { RemoteFile(name: $0, in: directory) }
        let links = files.indices.filter { files[$0].kind == .symlink }
        guard !links.isEmpty else { return files }
        let targets = await withTaskGroup(of: (Int, RemoteFile.Kind?).self) { group in
            for index in links {
                let path = files[index].path
                group.addTask {
                    (index, (try? await self.stat(path)).map { RemoteFile.kind(of: $0) })
                }
            }
            var result: [Int: RemoteFile.Kind] = [:]
            for await (index, kind) in group { result[index] = kind }
            return result
        }
        for (index, kind) in targets { files[index].targetKind = kind }
        return files
    }

    /// The login folder's `Downloads`, or the login folder if there is none.
    public func downloadsDirectory() async throws -> String {
        let home = try await realPath(".")
        let downloads = RemotePath.join(home, "Downloads")
        if let attributes = try? await stat(downloads), attributes.isDirectory { return downloads }
        return home
    }

    public func desktopDirectory() async throws -> String {
        let home = try await realPath(".")
        let path = try await realPath(RemotePath.join(home, "Desktop"))
        guard try await stat(path).isDirectory else { throw DesktopDirectoryError.unavailable }
        return path
    }

    /// `directory/name`, or `name (2)`, … if that is taken.
    public func freePath(in directory: String, name: String) async throws -> String {
        var candidate = RemotePath.join(directory, name)
        var number = 2
        while try await exists(candidate) {
            candidate = RemotePath.join(directory, RemotePath.numberedName(name, number))
            number += 1
        }
        return candidate
    }

    /// Deletes a file, a symlink (not what it points at) or a folder with everything in it.
    public func removeTree(_ path: String) async throws {
        let attributes = try await lstat(path)
        guard attributes.isDirectory else {
            try await removeFile(path)
            return
        }
        for name in try await listDirectory(path) where RemotePath.isSafeName(name.filename) {
            try await removeTree(RemotePath.join(path, name.filename))
        }
        try await removeDirectory(path)
    }

    // MARK: Download

    /// What downloading `file` copies. Inside folders, symlinks and special files are skipped.
    public func downloadPlan(for file: RemoteFile) async throws -> TransferPlan {
        var plan = TransferPlan()
        if file.isDirectoryLike {
            plan.add(.directory, "", source: file.path)
            try await walk(file.path, relative: "", into: &plan)
        } else {
            let attributes = try await stat(file.path)
            guard attributes.isRegularFile || attributes.permissions == nil else {
                throw TransferError.unsupportedItem(file.name)
            }
            plan.add(.file, "", source: file.path, size: attributes.size ?? 0, modified: attributes.modificationDate)
        }
        return plan
    }

    private func walk(_ directory: String, relative: String, into plan: inout TransferPlan) async throws {
        for name in try await listDirectory(directory) {
            try Task.checkCancellation()
            guard RemotePath.isSafeName(name.filename) else {
                plan.skipped += 1
                continue
            }
            let path = RemotePath.join(directory, name.filename)
            let child = TransferPlan.child(relative, name.filename)
            switch RemoteFile.kind(of: name.attributes, longname: name.longname) {
            case .directory:
                plan.add(.directory, child, source: path)
                try await walk(path, relative: child, into: &plan)
            case .file:
                plan.add(.file, child, source: path, size: name.attributes.size ?? 0,
                         modified: name.attributes.modificationDate)
            case .symlink, .other:
                plan.skipped += 1
            }
        }
    }

    /// Copies `plan` into `directory` as `name` (or `name (2)`, …) and returns
    /// where it ended up. Data goes to a hidden part file or folder first, so an
    /// interrupted download leaves nothing half-written behind. Files are
    /// marked as downloaded (quarantine), like a browser does.
    ///
    /// With `resume`, a lost connection keeps the part so the next attempt with the
    /// same `resume` continues it (E); a cancel or any other error removes it.
    public func download(_ plan: TransferPlan, named name: String, into directory: URL,
                         meter: TransferMeter, resume: TransferResume? = nil) async throws -> URL {
        let fileManager = FileManager.default
        let part = directory.appendingPathComponent(TransferResume.partName(name, token: resume?.token
                                                                                ?? Self.partToken()))
        let reuse = resume?.begin(plan) ?? false
        if !reuse { try? fileManager.removeItem(at: part) }
        do {
            for item in plan.items {
                try Task.checkCancellation()
                let local = item.relativePath.isEmpty ? part : part.appendingPathComponent(item.relativePath)
                switch item.kind {
                case .directory:
                    try fileManager.createDirectory(at: local, withIntermediateDirectories: true)
                case .file:
                    meter.begin(item.relativePath.isEmpty ? name : item.relativePath)
                    try await downloadFile(item.source, size: item.size, to: local, meter: meter,
                                           resume: resume, key: item.relativePath, reuse: reuse)
                    if let modified = item.modified {
                        try? fileManager.setAttributes([.modificationDate: modified], ofItemAtPath: local.path)
                    }
                    Self.markDownloaded(local)
                    meter.finishFile()
                }
            }
            let destination = TransferPlan.freeLocalURL(in: directory, name: name)
            try fileManager.moveItem(at: part, to: destination)
            if plan.isDirectory { Self.markDownloaded(destination) }
            resume?.reset()
            return destination
        } catch {
            if resume == nil || !TransferResume.canContinue(after: error) {
                try? fileManager.removeItem(at: part)
                resume?.reset()
            }
            throw error
        }
    }

    func downloadFile(_ remotePath: String, size: UInt64, to local: URL, meter: TransferMeter,
                              resume: TransferResume?, key: String, reuse: Bool) async throws {
        let handle = try await open(remotePath, flags: .read)
        let start: UInt64
        do {
            start = try await downloadContinuePoint(handle, local: local, size: size, key: key, resume: resume,
                                                    reuse: reuse)
        } catch {
            await uncancelled { try? await self.closeHandle(handle) }
            throw error
        }
        let fd = Darwin.open(local.path, O_WRONLY | O_CREAT | O_CLOEXEC | (start == 0 ? O_TRUNC : 0), 0o644)
        guard fd >= 0 else {
            let reason = String(cString: strerror(errno))
            await uncancelled { try? await self.closeHandle(handle) }
            throw TransferError.localWriteFailed(reason)
        }
        defer { Darwin.close(fd) }
        if start > 0 {
            // Later blocks may have landed before an earlier one was lost.
            ftruncate(fd, off_t(start))
            meter.skip(start)
            resume?.resumed(start)
        }
        resume?.confirm(key, start)
        var progress = ContiguousProgress(from: start)
        do {
            try await readPipelined(handle, from: start, expectedSize: size, meter: meter) { offset, data in
                let ok = data.withUnsafeBytes { raw -> Bool in
                    var written = 0
                    while written < raw.count {
                        let count = pwrite(fd, raw.baseAddress! + written, raw.count - written,
                                           off_t(offset) + off_t(written))
                        if count < 0 && errno == EINTR { continue }
                        if count <= 0 { return false }
                        written += count
                    }
                    return true
                }
                guard ok else { throw TransferError.localWriteFailed(String(cString: strerror(errno))) }
                meter.add(data.count)
                progress.add(offset: offset, count: data.count)
                resume?.confirm(key, progress.end)
            }
        } catch {
            ftruncate(fd, off_t(progress.end))
            await uncancelled { try? await self.closeHandle(handle) }
            throw error
        }
        try? await closeHandle(handle)
    }

    /// Keeps `outstandingRequests` reads in flight from `start` (fewer bytes while the meter's
    /// throttle limits them) and hands each block to
    /// `consume` (in arrival order, with its offset) until end of file.
    func readPipelined(_ handle: Data, from start: UInt64, expectedSize: UInt64, meter: TransferMeter,
                               consume: (UInt64, Data) throws -> Void) async throws {
        let limits = self.limits
        try await withThrowingTaskGroup(of: (UInt64, Int, Data?).self) { group in
            var next = start
            var inFlight = 0
            var inFlightBytes = 0
            var reachedEnd = false
            while true {
                // Up to the expected size in parallel; past it, one request at a time until EOF.
                while !reachedEnd && inFlight < limits.outstandingRequests && (next <= expectedSize || inFlight == 0) {
                    let chunk = meter.throttle?.chunkSize(limits.readLength) ?? limits.readLength
                    if inFlight > 0, let throttle = meter.throttle,
                       inFlightBytes + chunk > throttle.inFlightLimit(.max) { break }
                    try await meter.throttle?.take(chunk)
                    let offset = next
                    group.addTask { (offset, chunk, try await self.read(handle, offset: offset, length: chunk)) }
                    next += UInt64(chunk)
                    inFlight += 1
                    inFlightBytes += chunk
                }
                guard let (offset, requested, data) = try await group.next() else { return }
                inFlight -= 1
                inFlightBytes -= requested
                try Task.checkCancellation()
                if let data, !data.isEmpty {
                    try consume(offset, data)
                    if data.count < requested {
                        // A short read: ask for the rest of this block.
                        let rest = offset + UInt64(data.count)
                        let length = requested - data.count
                        group.addTask { (rest, length, try await self.read(handle, offset: rest, length: length)) }
                        inFlight += 1
                        inFlightBytes += length
                    }
                } else {
                    reachedEnd = true
                }
            }
        }
    }

    // MARK: Upload

    /// Copies a local plan into `remoteDirectory` as `name` (or `name (2)`, …)
    /// and returns the remote path. Goes to a hidden part file or folder first
    /// and is renamed at the end; on failure the part is removed, unless `resume`
    /// is given and the connection was lost (E).
    public func upload(_ plan: TransferPlan, named name: String, into remoteDirectory: String,
                       meter: TransferMeter, resume: TransferResume? = nil) async throws -> String {
        let part = RemotePath.join(remoteDirectory, TransferResume.partName(name, token: resume?.token
                                                                                ?? Self.partToken()))
        let reuse = resume?.begin(plan) ?? false
        var started = reuse
        do {
            if resume != nil, !reuse, (try? await lstat(part)) != nil {
                started = true
                try await removeTree(part)
            }
            for item in plan.items {
                try Task.checkCancellation()
                let remote = item.relativePath.isEmpty ? part : RemotePath.join(part, item.relativePath)
                started = true
                switch item.kind {
                case .directory:
                    let exists = reuse ? ((try? await lstat(remote))?.isDirectory ?? false) : false
                    if !exists { try await makeDirectory(remote) }
                case .file:
                    meter.begin(item.relativePath.isEmpty ? name : item.relativePath)
                    try await uploadFile(URL(fileURLWithPath: item.source), size: item.size, modified: item.modified,
                                         to: remote, meter: meter, resume: resume, key: item.relativePath,
                                         reuse: reuse)
                    meter.finishFile()
                }
            }
            let destination = try await freePath(in: remoteDirectory, name: name)
            try await rename(part, to: destination)
            resume?.reset()
            return destination
        } catch {
            if resume == nil || !TransferResume.canContinue(after: error) {
                if started { await uncancelled { try? await self.removeTree(part) } }
                resume?.reset()
            }
            throw error
        }
    }

    func uploadFile(_ local: URL, size: UInt64, modified: Date?, to remotePath: String, meter: TransferMeter,
                            resume: TransferResume?, key: String, reuse: Bool) async throws {
        let file = try FileHandle(forReadingFrom: local)
        defer { try? file.close() }
        let start = try await uploadContinuePoint(remotePath, local: local, size: size, key: key, resume: resume,
                                                  reuse: reuse)
        let handle = try await open(remotePath, flags: start == 0 ? [.write, .create, .truncate] : [.write, .create],
                                    attributes: SFTPAttributes(permissions: 0o644))
        var progress = ContiguousProgress(from: start)
        do {
            if start > 0 {
                try file.seek(toOffset: start)
                meter.skip(start)
                resume?.resumed(start)
            }
            resume?.confirm(key, start)
            let limits = self.limits
            try await withThrowingTaskGroup(of: (UInt64, Int).self) { group in
                var offset = start
                var inFlight = 0
                var inFlightBytes = 0
                var endOfFile = false
                while true {
                    while !endOfFile && inFlight < limits.outstandingRequests {
                        let length = meter.throttle?.chunkSize(limits.writeLength) ?? limits.writeLength
                        // Data already on its way keeps a slow link busy whatever the cap.
                        if inFlight > 0, let throttle = meter.throttle,
                           inFlightBytes + length > throttle.inFlightLimit(.max) { break }
                        let data = try file.read(upToCount: length) ?? Data()
                        if data.isEmpty {
                            endOfFile = true
                            break
                        }
                        try await meter.throttle?.take(data.count)
                        let at = offset
                        offset += UInt64(data.count)
                        group.addTask {
                            try await self.write(handle, offset: at, data: data)
                            return (at, data.count)
                        }
                        inFlight += 1
                        inFlightBytes += data.count
                    }
                    guard let (at, written) = try await group.next() else { return }
                    inFlight -= 1
                    inFlightBytes -= written
                    meter.add(written)
                    progress.add(offset: at, count: written)
                    resume?.confirm(key, progress.end)
                    try Task.checkCancellation()
                }
            }
            if let modified {
                let time = UInt32(clamping: Int(modified.timeIntervalSince1970))
                try? await setAttributes(handle, SFTPAttributes(accessTime: time, modificationTime: time))
            }
            try await closeHandle(handle)
        } catch {
            // Close even when cancelled: Windows cannot delete an open file.
            await uncancelled { try? await self.closeHandle(handle) }
            throw error
        }
    }

    // MARK: Helpers

    /// Runs `operation` in a task that does not inherit cancellation, for cleanup after a cancel.
    func uncancelled(_ operation: @escaping @Sendable () async -> Void) async {
        await Task { await operation() }.value
    }

    /// `com.apple.quarantine`, so Gatekeeper checks downloaded apps and scripts. Best effort.
    public static func markDownloaded(_ url: URL) {
        var values = URLResourceValues()
        values.quarantineProperties = ["LSQuarantineType": "LSQuarantineTypeOtherDownload",
                                       "LSQuarantineAgentName": "Soleil"]
        var target = url
        try? target.setResourceValues(values)
    }
}

private enum DesktopDirectoryError: LocalizedError {
    case unavailable
    var errorDescription: String? { "远程个人文件夹中没有可用的桌面目录" }
}
