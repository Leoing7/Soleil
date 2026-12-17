import AppKit
import Foundation
import SoleilCore
import Observation

/// One remote file opened in a local app. Saves are sent back automatically.
@Observable
@MainActor
final class RemoteEdit: Identifiable {
    enum State: Equatable {
        case downloading
        case synced(Date?)
        case uploading
        /// The remote file changed meanwhile: 覆盖 / 另存为副本 / 放弃.
        case conflict
        /// This save was not sent back ("放弃").
        case skipped
        case failed(String)
    }

    let id = UUID()
    let name: String
    private(set) var remotePath: String
    /// `~/Library/Caches/Soleil/Edit/<uuid>/`
    let folder: URL
    var state: State = .downloading

    @ObservationIgnored fileprivate var baseline: RemoteEditBaseline?
    /// The local file as last downloaded, uploaded or skipped.
    @ObservationIgnored fileprivate var sentSignature: LocalSignature?
    /// The local file at the previous check, for the 1 s debounce.
    @ObservationIgnored fileprivate var seenSignature: LocalSignature?
    /// The save that could not be sent; retried only after "传回" or another save.
    @ObservationIgnored fileprivate var failedSignature: LocalSignature?
    @ObservationIgnored fileprivate var watcher: DispatchSourceFileSystemObject?

    var localURL: URL { folder.appendingPathComponent(name) }

    init(file: RemoteFile, cache: URL) {
        name = file.name
        remotePath = file.path
        folder = cache.appendingPathComponent(id.uuidString, isDirectory: true)
    }

    /// Changes on this Mac that are not on the remote computer yet.
    var hasUnsentChanges: Bool {
        guard sentSignature != nil else { return false }
        switch state {
        case .uploading, .conflict, .failed: return true
        case .downloading, .synced, .skipped: return currentSignature != sentSignature
        }
    }

    fileprivate var currentSignature: LocalSignature? { LocalSignature(localURL) }

    /// A still copy of this save, taken before upload so the bytes sent and their hash agree
    /// even if the editor saves again meanwhile. Hidden, so recovery skips it.
    fileprivate func snapshot() throws -> (url: URL, sha256: Data) {
        let copy = folder.appendingPathComponent(".send-\(name)")
        try? FileManager.default.removeItem(at: copy)
        try FileManager.default.copyItem(at: localURL, to: copy)
        return (copy, try sha256OfFile(copy))
    }

    /// Keeps the cache marker in step, so unsent changes survive a crash or a failed move.
    fileprivate func updateUnsentMarker() {
        RemoteEditCache.setUnsent(hasUnsentChanges, folder: folder)
    }

    fileprivate func retarget(_ path: String) { remotePath = path }
}

struct LocalSignature: Equatable {
    let size: UInt64
    let modified: Date
    let inode: UInt64

    init?(_ url: URL) {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = (attributes[.size] as? NSNumber)?.uint64Value,
              let modified = attributes[.modificationDate] as? Date else { return nil }
        self.size = size
        self.modified = modified
        inode = (attributes[.systemFileNumber] as? NSNumber)?.uint64Value ?? 0
    }
}

/// The files of one connection being edited locally. Downloads into
/// `~/Library/Caches/Soleil/Edit/<uuid>/`, opens the file, and after each save that
/// stays unchanged for a second uploads it to a part file and renames it over the original.
@Observable
@MainActor
final class RemoteEditor {
    static var cacheFolder: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Soleil/Edit", isDirectory: true)
    }

    private(set) var edits: [RemoteEdit] = []
    var error: String?

    /// The file browser's SFTP client while it is connected.
    @ObservationIgnored var client: @MainActor () -> SFTPClient? = { nil }
    @ObservationIgnored private var poll: Task<Void, Never>?

    /// Edit folders left behind by a crash or a failed move; nothing is being edited at launch.
    /// Files with unsent changes go to the Downloads folder (or stay in the cache if that fails).
    static func removeLeftovers() {
        RemoteEditCache.recoverLeftovers(in: cacheFolder, to: FileBrowserModel.localDownloadsFolder)
    }

    var hasUnsentChanges: Bool { edits.contains(where: \.hasUnsentChanges) }

    /// Apps that can open `file`, the default first.
    static func applications(for file: RemoteFile) -> [URL] {
        let probe = URL(fileURLWithPath: "/tmp").appendingPathComponent(file.name)
        var apps = NSWorkspace.shared.urlsForApplications(toOpen: probe)
        if apps.isEmpty, let editor = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.TextEdit") {
            apps = [editor]
        }
        return Array(apps.prefix(12))
    }

    func edit(_ file: RemoteFile, with application: URL?) {
        if let open = edits.first(where: { $0.remotePath == file.path && $0.state != .downloading }) {
            reveal(open, in: application)
            return
        }
        guard let client = client() else {
            error = "还没连上 SSH 服务器。"
            return
        }
        let edit = RemoteEdit(file: file, cache: Self.cacheFolder)
        edits.append(edit)
        Task {
            do {
                try FileManager.default.createDirectory(at: edit.folder, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
                let plan = try await client.downloadPlan(for: file)
                guard !plan.isDirectory else { throw TransferError.unsupportedItem(file.name) }
                _ = try await client.download(plan, named: file.name, into: edit.folder, meter: TransferMeter())
                edit.baseline = RemoteEditBaseline(try await client.stat(file.path),
                                                   sha256: try sha256OfFile(edit.localURL))
                edit.sentSignature = edit.currentSignature
                edit.seenSignature = edit.sentSignature
                edit.state = .synced(nil)
                watch(edit)
                reveal(edit, in: application)
            } catch {
                edit.state = .failed("无法下载：\(error.localizedDescription)")
            }
        }
    }

    private func reveal(_ edit: RemoteEdit, in application: URL?) {
        let configuration = NSWorkspace.OpenConfiguration()
        if let application {
            NSWorkspace.shared.open([edit.localURL], withApplicationAt: application, configuration: configuration)
        } else {
            NSWorkspace.shared.open(edit.localURL)
        }
    }

    func showInFinder(_ edit: RemoteEdit) {
        NSWorkspace.shared.activateFileViewerSelecting([edit.localURL])
    }

    // MARK: Watching

    /// Editors that save by replacing the file change the folder; the poll catches in-place writes.
    private func watch(_ edit: RemoteEdit) {
        let fd = Darwin.open(edit.folder.path, O_EVTONLY)
        if fd >= 0 {
            let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .rename,
                                                                                                    .delete, .extend],
                                                                   queue: .main)
            source.setEventHandler { [weak self] in
                MainActor.assumeIsolated { self?.startPolling() }
            }
            source.setCancelHandler { Darwin.close(fd) }
            source.resume()
            edit.watcher = source
        }
        startPolling()
    }

    private func startPolling() {
        guard poll == nil else { return }
        poll = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, !self.edits.isEmpty else { break }
                self.check()
            }
            self?.poll = nil
        }
    }

    private func check() {
        for edit in edits {
            if edit.state != .downloading { edit.updateUnsentMarker() }
            switch edit.state {
            case .synced, .skipped, .failed: break
            case .downloading, .uploading, .conflict: continue
            }
            guard let signature = edit.currentSignature, signature != edit.sentSignature else {
                edit.seenSignature = edit.currentSignature
                continue
            }
            if case .failed = edit.state, signature == edit.failedSignature { continue }
            // Unchanged for a second: the save is complete.
            if signature == edit.seenSignature {
                send(edit, expecting: edit.baseline)
            } else {
                edit.seenSignature = signature
            }
        }
    }

    // MARK: Sending back

    /// "传回": now, without waiting for the next save.
    func sendNow(_ edit: RemoteEdit) {
        send(edit, expecting: edit.baseline)
    }

    /// "覆盖"
    func overwrite(_ edit: RemoteEdit) {
        send(edit, expecting: nil)
    }

    /// "另存为副本": uploads next to the original as `name (2)`, which later saves then update.
    func saveAsCopy(_ edit: RemoteEdit) {
        guard let client = client() else {
            edit.state = .failed("SSH 连接已断开，重新连接后再试。")
            return
        }
        let signature = edit.currentSignature
        edit.state = .uploading
        Task {
            do {
                try await sendCopy(edit, client: client, signature: signature)
            } catch {
                edit.state = .failed(error.localizedDescription)
            }
        }
    }

    /// Uploads this save as a new file next to the original; later saves update the copy.
    private func sendCopy(_ edit: RemoteEdit, client: SFTPClient, signature: LocalSignature?) async throws {
        let snapshot = try edit.snapshot()
        defer { try? FileManager.default.removeItem(at: snapshot.url) }
        let copy = try await client.createCopy(of: snapshot.url, in: RemotePath.parent(of: edit.remotePath),
                                               name: edit.name)
        edit.retarget(copy.path)
        edit.baseline = RemoteEditBaseline(copy.attributes, sha256: snapshot.sha256)
        edit.sentSignature = signature
        edit.seenSignature = signature
        edit.state = .synced(Date())
        edit.updateUnsentMarker()
    }

    /// "放弃": this save stays on this Mac only; the next save is sent again (and checked again).
    func skip(_ edit: RemoteEdit) {
        edit.sentSignature = edit.currentSignature
        edit.seenSignature = edit.sentSignature
        edit.state = .skipped
    }

    private func send(_ edit: RemoteEdit, expecting baseline: RemoteEditBaseline?) {
        guard let client = client() else {
            edit.failedSignature = edit.currentSignature
            edit.state = .failed("SSH 连接已断开，重新连接后点“传回”。")
            return
        }
        let signature = edit.currentSignature
        edit.state = .uploading
        Task {
            do {
                let snapshot = try edit.snapshot()
                defer { try? FileManager.default.removeItem(at: snapshot.url) }
                let attributes = try await client.replaceFile(edit.remotePath, with: snapshot.url, expected: baseline)
                edit.baseline = RemoteEditBaseline(attributes, sha256: snapshot.sha256)
                edit.sentSignature = signature
                edit.seenSignature = signature
                edit.state = .synced(Date())
                edit.updateUnsentMarker()
            } catch RemoteEditError.changedOnServer {
                edit.state = .conflict
            } catch RemoteEditError.noSafeReplace {
                // Without an atomic rename the original stays as it is; this save becomes a copy.
                let original = RemotePath.lastComponent(edit.remotePath)
                do {
                    try await sendCopy(edit, client: client, signature: signature)
                    self.error = "服务器不能安全替换“\(original)”，这次保存已另存为“\(RemotePath.lastComponent(edit.remotePath))”。"
                } catch {
                    edit.failedSignature = signature
                    edit.state = .failed(error.localizedDescription)
                }
            } catch {
                edit.failedSignature = signature
                edit.state = .failed(error.localizedDescription)
            }
        }
    }

    /// Sends every unsent change that has no conflict; true when nothing unsent is left.
    func sendAll() async -> Bool {
        for edit in edits where edit.hasUnsentChanges && edit.state != .conflict && edit.state != .uploading {
            send(edit, expecting: edit.baseline)
        }
        while edits.contains(where: { $0.state == .uploading }) {
            try? await Task.sleep(for: .milliseconds(100))
        }
        return !hasUnsentChanges
    }

    // MARK: Closing

    func stop(_ edit: RemoteEdit) {
        edit.watcher?.cancel()
        edit.watcher = nil
        try? FileManager.default.removeItem(at: edit.folder)
        edits.removeAll { $0 === edit }
    }

    /// Stops watching; files with unsent changes move to the Downloads folder. A file that cannot
    /// be moved stays in its marked cache folder and is moved at the next launch.
    func keepCopies(reveal: Bool = true) {
        var kept: [URL] = []
        var stuck: [URL] = []
        for edit in edits {
            edit.watcher?.cancel()
            edit.watcher = nil
            if edit.hasUnsentChanges, FileManager.default.fileExists(atPath: edit.localURL.path) {
                RemoteEditCache.setUnsent(true, folder: edit.folder)
                guard let target = RemoteEditCache.move(edit.localURL, into: FileBrowserModel.localDownloadsFolder)
                else {
                    stuck.append(edit.localURL)
                    continue
                }
                kept.append(target)
            }
            try? FileManager.default.removeItem(at: edit.folder)
        }
        edits.removeAll()
        if !stuck.isEmpty {
            error = "有 \(stuck.count) 个文件没能移到“下载”，修改仍保存在本机，下次打开 Soleil 时再移。"
            if reveal { NSWorkspace.shared.activateFileViewerSelecting(stuck) }
        }
        if reveal, !kept.isEmpty { NSWorkspace.shared.activateFileViewerSelecting(kept) }
    }

    func stopAll() {
        for edit in edits { stop(edit) }
    }

    /// When the file window closes. Asks first if changes have not been sent back.
    /// Returns when the editor no longer needs the connection.
    func windowClosed() async {
        guard !edits.isEmpty else { return }
        guard hasUnsentChanges else {
            stopAll()
            return
        }
        let unsent = edits.filter(\.hasUnsentChanges)
        let alert = NSAlert()
        alert.messageText = unsent.count == 1
            ? "“\(unsent[0].name)”的修改还没有传回远程电脑"
            : "\(unsent.count) 个文件的修改还没有传回远程电脑"
        alert.informativeText = "关闭后，这些文件的保存不再传回。"
        alert.addButton(withTitle: "传回后关闭")
        alert.addButton(withTitle: "把副本移到“下载”")
        alert.addButton(withTitle: "放弃修改")
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            if await sendAll() {
                stopAll()
            } else {
                keepCopies()
                error = "有文件没能传回（远程文件已被改过或连接中断），本地副本已移到“下载”文件夹。"
            }
        case .alertSecondButtonReturn:
            keepCopies()
        default:
            stopAll()
        }
    }
}
