import AppKit
import Foundation
import SoleilCore

// File browser extras — root mode, previews, chmod, archives, favorites and recent folders,
// checksums, packed transfers, copies between servers and folder sync.

/// A write in root mode, waiting for the user's yes.
struct RootAction: Identifiable {
    let id = UUID()
    let summary: String
    let run: @MainActor () -> Void
}

/// The SHA-256 comparison after a transfer.
enum TransferVerification: Equatable {
    case checking
    case matched(Int)
    case mismatched([String])
    case unavailable(String)
}

/// A file shown in the preview sheet.
struct FilePreview: Identifiable {
    enum Content {
        case text(String)
        case image(NSImage)
        case pdf(Data)
        case table([[String]])
        case loading
        case failed(String)
    }

    let id = UUID()
    let file: RemoteFile
    var content: Content
    var truncated = false

    enum Kind {
        case text, image, pdf, csv
    }

    static func kind(of name: String) -> Kind? {
        let ext = (name as NSString).pathExtension.lowercased()
        if ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tif", "tiff", "ico", "svg"].contains(ext) { return .image }
        if ext == "pdf" { return .pdf }
        if ["csv", "tsv"].contains(ext) { return .csv }
        let textNames: Set = ["makefile", "dockerfile", "license", "readme", "changelog", "authors", "copying"]
        if textNames.contains(name.lowercased()) || name.hasPrefix(".") { return .text }
        let textExtensions: Set = [
            "txt", "md", "markdown", "log", "json", "jsonl", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml",
            "html", "htm", "css", "js", "mjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "c", "h", "cc", "cpp",
            "hpp", "m", "mm", "swift", "java", "kt", "sh", "bash", "zsh", "fish", "ps1", "bat", "sql", "lua",
            "pl", "r", "env", "properties", "gradle", "service", "rules", "lock", "diff", "patch", "tex", "rst",
            "srt", "vtt", "gitignore", "dockerignore", "editorconfig", "plist", "csproj", "sln",
        ]
        return textExtensions.contains(ext) ? .text : nil
    }

    static func limit(for kind: Kind) -> Int {
        switch kind {
        case .text, .csv: 2 * 1024 * 1024
        case .image, .pdf: 40 * 1024 * 1024
        }
    }
}

/// Folder sync as the sheet sees it.
enum SyncState {
    case idle
    case scanning
    case ready(FolderSync)
    case running(done: Int, total: Int)
    case finished(String)
    case failed(String)
}

/// Favorites and recent folders per browser, in `file-places.json`.
@MainActor
enum FilePlaces {
    private struct Entry: Codable {
        var favorites: [String] = []
        var recent: [String] = []
    }

    private static var cache: [String: Entry]?

    private static var url: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Soleil/file-places.json")
    }

    private static func load() -> [String: Entry] {
        if let cache { return cache }
        let loaded = (try? JSONDecoder().decode([String: Entry].self, from: Data(contentsOf: url))) ?? [:]
        cache = loaded
        return loaded
    }

    static func places(_ id: UUID) -> (favorites: [String], recent: [String]) {
        let entry = load()[id.uuidString] ?? Entry()
        return (entry.favorites, entry.recent)
    }

    static func save(_ id: UUID, favorites: [String], recent: [String]) {
        var all = load()
        all[id.uuidString] = Entry(favorites: favorites, recent: recent)
        cache = all
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(all) { try? data.write(to: url, options: .atomic) }
    }

    static func forget(_ id: UUID) {
        var all = load()
        guard all.removeValue(forKey: id.uuidString) != nil else { return }
        cache = all
        if let data = try? JSONEncoder().encode(all) { try? data.write(to: url, options: .atomic) }
    }
}

extension FileBrowserModel {
    // MARK: Server mode

    static func subsystemMissing(_ error: SFTPConnectError) -> Bool {
        guard case let .exited(_, stderr) = error else { return false }
        return stderr.contains { $0.localizedCaseInsensitiveContains("subsystem request failed") }
    }

    static func serverMissing(_ error: SFTPConnectError) -> Bool {
        guard case let .exited(_, stderr) = error else { return false }
        return stderr.contains { $0.contains(SFTPServerCommand.missingMarker) }
    }

    /// Why root mode could not start, when it was sudo.
    static func rootFailure(_ error: SFTPConnectError) -> (title: String, detail: String)? {
        guard case let .exited(_, stderr) = error else { return nil }
        if stderr.contains(where: { $0.contains("password is required") || $0.contains("a terminal is required") }) {
            return ("root 身份需要免密 sudo",
                    "Soleil 只用 sudo -n，不输入 sudo 密码。请在服务器的 sudoers 里给这个账号配置 NOPASSWD，或关闭 root 身份。")
        }
        if stderr.contains(where: { $0.contains("not in the sudoers") || $0.contains("not allowed to") }) {
            return ("这个账号不能用 sudo", "服务器的 sudoers 没有允许这个账号。请关闭 root 身份。")
        }
        if stderr.contains(where: { $0.contains("sudo: command not found") || $0.contains("sudo: not found") }) {
            return ("服务器没有 sudo", "这台服务器没有安装 sudo，不能用 root 身份管理文件。")
        }
        if serverMissing(error) {
            return ("这台服务器不能传文件", "找不到 sftp-server 或 Perl。")
        }
        return nil
    }

    /// Turns root mode on or off and logs in again.
    func setRootMode(_ on: Bool) {
        guard on != rootMode else { return }
        rootMode = on
        pendingRootAction = nil
        disconnect()
        connect()
    }

    /// In root mode, asks first; otherwise runs `action` at once.
    func confirmingRoot(_ summary: String, _ action: @escaping @MainActor () -> Void) {
        if rootMode {
            pendingRootAction = RootAction(summary: summary, run: action)
        } else {
            action()
        }
    }

    // MARK: Favorites and recent folders

    func loadPlaces() {
        let places = FilePlaces.places(profileID)
        favorites = places.favorites
        recent = places.recent
    }

    func noteVisited(_ folder: String) {
        if favorites.isEmpty && recent.isEmpty { loadPlaces() }
        var list = recent.filter { $0 != folder }
        list.insert(folder, at: 0)
        recent = Array(list.prefix(12))
        FilePlaces.save(profileID, favorites: favorites, recent: recent)
    }

    func toggleFavorite(_ folder: String) {
        if favorites.contains(folder) {
            favorites.removeAll { $0 == folder }
        } else {
            favorites.append(folder)
        }
        FilePlaces.save(profileID, favorites: favorites, recent: recent)
    }

    // MARK: Commands over the same login

    /// Runs the POSIX or the Windows form of a script, whichever the server needs.
    func runTool(_ posix: RemoteScript, windows: RemoteScript?, input: String,
                 timeout: Duration = .seconds(120)) async throws -> RemoteCommandOutput {
        let script: RemoteScript
        if isWindowsServer {
            guard let windows else { throw ToolError.unsupportedOnWindows }
            script = windows
        } else {
            script = posix
        }
        do {
            return try await environment.runCommand(profileID, script, Data(input.utf8), timeout)
        } catch let error as RemoteCommandError {
            throw ToolError.command(error.message)
        } catch {
            throw ToolError.command(error.localizedDescription)
        }
    }

    enum ToolError: LocalizedError {
        case unsupportedOnWindows
        case command(String)
        case failed(String)
        var errorDescription: String? {
            switch self {
            case .unsupportedOnWindows: "Windows 服务器不支持这个操作"
            case .command(let message): message
            case .failed(let message): message
            }
        }
    }

    // MARK: Disks

    enum DiskList: Equatable {
        case idle, loading
        case loaded([RemoteDisk])
        case failed(String)
    }

    func loadDisks() {
        if case .loaded = disks {} else { disks = .loading }
        Task {
            do {
                let output = try await runTool(RemoteDisks.listScript, windows: RemoteDisks.listWindows, input: "",
                                               timeout: .seconds(20))
                guard let list = RemoteDisks.parse(output.text) else {
                    throw ToolError.failed("没能读到服务器的磁盘列表")
                }
                disks = .loaded(list)
            } catch {
                disks = .failed(error.localizedDescription)
            }
        }
    }

    /// Mounts an unmounted disk, then opens it.
    func mount(_ disk: RemoteDisk) {
        guard let device = disk.device else { return }
        runDiskAction(.mount, target: device, disk: disk) { [self] list in
            if let mounted = list.first(where: { $0.device == device }), let point = mounted.mountPoint {
                open(point)
            }
        }
    }

    /// 推出: ejects the disk (with the other volumes on it) or unmounts the volume.
    func release(_ disk: RemoteDisk) {
        guard let release = disk.release else { return }
        let leaving = disk.mountPoint.map { point in path == point || path.hasPrefix(point + "/") } ?? false
        switch release {
        case .eject(let whole):
            runDiskAction(.eject, target: whole, disk: disk) { [self] _ in if leaving { goHome() } }
        case .unmount(let target):
            runDiskAction(.unmount, target: target, disk: disk) { [self] _ in if leaving { goHome() } }
        }
    }

    private func runDiskAction(_ action: RemoteDisks.Action, target: String, disk: RemoteDisk,
                               then: @escaping @MainActor ([RemoteDisk]) -> Void) {
        guard RemoteDisks.isSafeTarget(target), diskBusy == nil, !isWindowsServer else { return }
        diskBusy = disk.id
        let title = switch action {
        case .mount: "挂载"
        case .unmount: "卸载"
        case .eject: "推出"
        }
        Task {
            defer { diskBusy = nil }
            do {
                let output = try await runTool(RemoteDisks.actionScript, windows: nil,
                                               input: action.rawValue + "\n" + target + "\n", timeout: .seconds(60))
                guard output.succeeded else {
                    noteActivity(title + "磁盘", disk.name, ok: false)
                    let detail = output.stderr.suffix(3).joined(separator: "\n")
                    throw ToolError.failed(output.status == 7
                        ? "服务器不允许通过 SSH \(title)磁盘：需要 udisks 的权限或免密 sudo。"
                        : "没能\(title)“\(disk.name)”" + (detail.isEmpty ? "（退出码 \(output.status)）。" : "：\(detail)"))
                }
                noteActivity(title + "磁盘", disk.name)
                let listed = try await runTool(RemoteDisks.listScript, windows: nil, input: "", timeout: .seconds(20))
                let list = RemoteDisks.parse(listed.text) ?? []
                disks = .loaded(list)
                then(list)
            } catch {
                operationError = error.localizedDescription
                loadDisks()
            }
        }
    }

    // MARK: Preview

    func showPreview(_ file: RemoteFile) {
        guard let kind = FilePreview.kind(of: file.name), let ready = readyConnection() else { return }
        var preview = FilePreview(file: file, content: .loading)
        self.preview = preview
        let id = preview.id
        Task {
            do {
                let (data, truncated) = try await ready.transport.client.readPrefix(file.path,
                                                                                     limit: FilePreview.limit(for: kind))
                switch kind {
                case .text, .csv:
                    let text = String(data: data, encoding: .utf8)
                        ?? String(data: data, encoding: .isoLatin1) ?? String(decoding: data, as: UTF8.self)
                    preview.content = kind == .csv ? .table(CSVTable.parse(text)) : .text(text)
                case .image:
                    guard !truncated, let image = NSImage(data: data) else {
                        throw ToolError.failed(truncated ? "图片太大，请下载后查看" : "无法显示这张图片")
                    }
                    preview.content = .image(image)
                case .pdf:
                    guard !truncated else { throw ToolError.failed("PDF 太大，请下载后查看") }
                    preview.content = .pdf(data)
                }
                preview.truncated = truncated
            } catch {
                preview.content = .failed(error.localizedDescription)
            }
            if self.preview?.id == id { self.preview = preview }
        }
    }

    // MARK: Permissions

    /// The sheet's button is the confirmation (it says "以 root 身份" in root mode).
    func changePermissions(_ files: [RemoteFile], to mode: UInt32) {
        let detail = String(mode & 0o7777, radix: 8) + " " + files.map(\.path).joined(separator: ", ")
        perform(record: ("修改权限", detail)) { client, _ in
            for file in files {
                try await client.setAttributes(path: file.path, SFTPAttributes(permissions: mode & 0o7777))
            }
        }
    }

    // MARK: Archives

    func extract(_ file: RemoteFile) {
        confirmingRoot("解压“\(file.name)”") { [self] in
            guard let ready = readyConnection() else { return }
            let folder = RemotePath.parent(of: file.path)
            Task {
                do {
                    let target = try await ready.transport.client.freePath(in: folder,
                                                                           name: RemoteFileScripts.extractedName(file.name))
                    let output = try await runTool(RemoteFileScripts.extract, windows: RemoteFileScripts.extractWindows,
                                                   input: file.path + "\n" + target + "\n", timeout: .seconds(600))
                    switch output.status {
                    case 0: break
                    case 3: throw ToolError.failed("无法在 \(folder) 新建文件夹")
                    case 4: throw ToolError.failed("服务器上没有解压这种文件的工具（unzip、7z 或 unrar）")
                    case 5: throw ToolError.failed("不认识这种压缩文件")
                    default:
                        throw ToolError.failed(output.stderr.last ?? "解压失败（退出码 \(output.status)）")
                    }
                    noteActivity("解压", file.path)
                    if path == folder { await load(folder) }
                } catch {
                    noteActivity("解压", file.path, ok: false)
                    operationError = "解压失败：\(error.localizedDescription)"
                }
            }
        }
    }

    // MARK: Packed transfers

    func downloadPacked(_ files: [RemoteFile], into directory: URL = FileBrowserModel.localDownloadsFolder) {
        guard let ready = readyConnection() else { return }
        guard !isWindowsServer else {
            operationError = "打包传输需要 Linux 或 macOS 服务器"
            return
        }
        enqueue(files.map {
            let transfer = FileTransfer(download: $0, into: directory, expectedRoute: ready.expectedRoute)
            transfer.packed = true
            transfer.destinationText += "（打包）"
            return transfer
        })
    }

    func uploadPacked(_ urls: [URL]) {
        guard !isWindowsServer else {
            operationError = "打包传输需要 Linux 或 macOS 服务器"
            return
        }
        let folder = path
        confirmingRoot("打包上传 \(urls.count) 项到 \(folder)") { [self] in
            guard let ready = readyConnection(), !folder.isEmpty else { return }
            enqueue(urls.map {
                let transfer = FileTransfer(upload: $0, to: .remote(folder), expectedRoute: ready.expectedRoute)
                transfer.packed = true
                transfer.destinationText += "（打包）"
                return transfer
            })
        }
    }

    /// One packed transfer: a `.tar.gz` made at the source, copied over SFTP and unpacked at the
    /// destination under a free name.
    func runPacked(_ transfer: FileTransfer, using ready: ActiveConnection, meter: TransferMeter) async throws {
        let client = ready.transport.client
        let fileManager = FileManager.default
        switch transfer.direction {
        case .download:
            guard let file = transfer.remoteFile, case let .local(directory) = transfer.destination else { return }
            let output = try await runTool(RemoteFileScripts.pack, windows: nil, input: file.path + "\n",
                                           timeout: .seconds(1800))
            guard output.succeeded, let archive = RemoteFileScripts.packedPath(output.text) else {
                throw ToolError.failed("服务器上打包失败（退出码 \(output.status)）")
            }
            defer { Task { try? await client.removeFile(archive) } }
            try requireRoute(for: transfer, connection: ready)
            let staging = directory.appendingPathComponent(".\(file.name).soleil-unpack-\(SFTPClient.partToken())")
            try fileManager.createDirectory(at: staging, withIntermediateDirectories: true)
            defer { try? fileManager.removeItem(at: staging) }
            let plan = try await client.downloadPlan(for: RemoteFile(name: "pack.tar.gz", path: archive, kind: .file))
            start(transfer, plan: plan)
            let local = try await client.download(plan, named: "pack.tar.gz", into: staging, meter: meter)
            try await LocalArchive.unpack(local, into: staging)
            let unpacked = staging.appendingPathComponent(file.name)
            guard fileManager.fileExists(atPath: unpacked.path) else { throw ToolError.failed("压缩包里没有“\(file.name)”") }
            var target = directory.appendingPathComponent(file.name)
            var number = 2
            while fileManager.fileExists(atPath: target.path) {
                target = directory.appendingPathComponent(RemotePath.numberedName(file.name, number))
                number += 1
            }
            try fileManager.moveItem(at: unpacked, to: target)
            SFTPClient.markDownloaded(target)
            if let walker = fileManager.enumerator(at: target, includingPropertiesForKeys: nil) {
                while let item = walker.nextObject() as? URL { SFTPClient.markDownloaded(item) }
            }
            transfer.resultURL = target
        case .upload:
            guard let url = transfer.localURL, case let .remote(folder) = transfer.destination else { return }
            let scratch = fileManager.temporaryDirectory.appendingPathComponent("Soleil-pack-\(UUID().uuidString)")
            try fileManager.createDirectory(at: scratch, withIntermediateDirectories: true)
            defer { try? fileManager.removeItem(at: scratch) }
            let archive = try await LocalArchive.pack(url, into: scratch)
            try requireRoute(for: transfer, connection: ready)
            let plan = try TransferPlan.upload(archive)
            start(transfer, plan: plan)
            let token = SFTPClient.partToken()
            let remoteArchive = try await client.upload(plan, named: ".\(url.lastPathComponent).\(token).soleil-pack.tar.gz",
                                                        into: folder, meter: meter)
            let final = try await client.freePath(in: folder, name: url.lastPathComponent)
            let staging = RemotePath.join(folder, ".\(url.lastPathComponent).soleil-unpack-\(token)")
            let output = try await runTool(RemoteFileScripts.unpack, windows: nil,
                                           input: [remoteArchive, staging, url.lastPathComponent, final]
                                               .joined(separator: "\n") + "\n",
                                           timeout: .seconds(1800))
            guard output.succeeded else {
                Task { try? await client.removeFile(remoteArchive) }
                throw ToolError.failed("服务器上解包失败（退出码 \(output.status)）")
            }
            transfer.resultPath = final
            if path == folder { await load(folder) }
        }
    }

    // MARK: Checksums

    /// Compares SHA-256 of both ends after a finished transfer.
    func verify(_ transfer: FileTransfer) {
        let local: URL?
        let remote: String?
        switch transfer.direction {
        case .download: (local, remote) = (transfer.resultURL, transfer.remoteFile?.path)
        case .upload: (local, remote) = (transfer.localURL, transfer.resultPath)
        }
        guard let local, let remote else { return }
        transfer.verification = .checking
        Task {
            do {
                async let localSums = Task.detached { try FileChecksums.local(local) }.value
                let output = try await runTool(RemoteFileScripts.checksumPosix, windows: RemoteFileScripts.checksumWindows,
                                               input: remote + "\n", timeout: .seconds(1800))
                guard let remoteSums = RemoteFileScripts.parseChecksums(output.text) else {
                    let mine = try await localSums
                    if mine.isEmpty { transfer.verification = .matched(0); return }
                    throw ToolError.failed(output.status == 4 ? "服务器上没有 sha256sum" : "服务器没有返回校验值")
                }
                let mine = try await localSums
                // A single file may have a different name at each end ("name (2)").
                if mine.count == 1, remoteSums.count == 1 {
                    transfer.verification = mine.values.first == remoteSums.values.first
                        ? .matched(1) : .mismatched([transfer.name])
                } else if let differences = FileChecksums.differences(mine, remoteSums) {
                    transfer.verification = .mismatched(differences)
                } else {
                    transfer.verification = .matched(mine.count)
                }
            } catch {
                transfer.verification = .unavailable(error.localizedDescription)
            }
        }
    }

    // MARK: Copy to another server

    var copyTargets: [(id: UUID, name: String)] {
        environment.copyTargets().filter { $0.id != profileID }
    }

    /// Copies `files` to `targetID`'s `folder` (empty: its home), through this Mac: each item is
    /// downloaded to a temporary folder, then uploaded with the target's own login.
    func copy(_ files: [RemoteFile], to targetID: UUID, folder: String) {
        guard let browsers else { return }
        copy(files, into: browsers.model(for: targetID), folder: folder)
    }

    /// The same, into another window's browser (a drag between file windows).
    func copy(_ files: [RemoteFile], into target: FileBrowserModel, folder: String) {
        guard readyConnection() != nil, !files.isEmpty else { return }
        let names = files.count == 1 ? "“\(files[0].name)”" : " \(files.count) 个项目"
        // A target in root mode writes as root: it asks first, as its own uploads do.
        target.confirmingRoot("把\(names)复制到 \(folder.isEmpty ? target.home : folder)") { [self] in
            relay(files, into: target, folder: folder)
        }
    }

    private func relay(_ files: [RemoteFile], into target: FileBrowserModel, folder: String) {
        let targetName = target.profile?.name ?? "另一台服务器"
        relays += 1
        target.relays += 1
        Task {
            defer {
                relays -= 1
                target.relays -= 1
                if !keepsLogin { disconnect() }
                if !target.keepsLogin { target.disconnect() }
            }
            guard await target.connectAndWait() else {
                operationError = "没能登录“\(targetName)”。请先打开它的文件窗口登录一次，再复制。"
                return
            }
            let destination = folder.isEmpty ? target.home : folder
            let staging: URL
            do {
                staging = FileManager.default.temporaryDirectory
                    .appendingPathComponent("Soleil-relay-\(UUID().uuidString)", isDirectory: true)
                try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
            } catch {
                operationError = error.localizedDescription
                return
            }
            defer { try? FileManager.default.removeItem(at: staging) }
            for file in files {
                guard let ready = readyConnection() else { return }
                let down = FileTransfer(download: file, into: staging, expectedRoute: ready.expectedRoute)
                down.destinationText = "\(profile?.name ?? "") → \(targetName)"
                enqueue([down])
                guard await Self.settle(down), let local = down.resultURL else { continue }
                guard let up = target.relayUpload(local, to: destination, from: profile?.name ?? "") else { return }
                _ = await Self.settle(up)
                try? FileManager.default.removeItem(at: local)
            }
        }
    }

    /// Rows dropped here from another file window. Same host: moved into the folder shown (copied
    /// with ⌥); another host: copied through this Mac. A name already taken gets "name (2)", as
    /// transfers do; items already in this folder are left alone.
    func receive(_ drags: [RemoteFileDrag], copying: Bool) {
        guard let browsers, !path.isEmpty else { return }
        let folder = path
        var bySource: [UUID: [RemoteFile]] = [:]
        for drag in drags { bySource[drag.window, default: []].append(drag.file) }
        for (window, files) in bySource {
            guard let source = browsers.model(windowKey: window) else { continue }
            if source.profileID != profileID {
                source.copy(files, into: self, folder: folder)
                continue
            }
            // Same host: items already in this folder (or the folder itself) stay where they are.
            let files = files.filter { RemotePath.parent(of: $0.path) != folder && $0.path != folder }
            guard !files.isEmpty else { continue }
            if copying {
                source.copy(files, into: self, folder: folder)
            } else {
                move(files, into: folder, refreshing: source)
            }
        }
    }

    private func move(_ files: [RemoteFile], into folder: String, refreshing source: FileBrowserModel) {
        // A folder dropped into itself or below would vanish into its own subtree.
        let files = files.filter { !(folder + "/").hasPrefix($0.path + "/") }
        guard !files.isEmpty else { return }
        let names = files.count == 1 ? "“\(files[0].name)”" : " \(files.count) 个项目"
        confirmingRoot("把\(names)移动到 \(folder)") { [self] in
            perform(record: ("移动", files.map(\.path).joined(separator: ", ") + " → " + folder)) { client, _ in
                for file in files {
                    var target = RemotePath.join(folder, file.name)
                    var number = 2
                    while try await client.exists(target) {
                        target = RemotePath.join(folder, RemotePath.numberedName(file.name, number))
                        number += 1
                    }
                    try await client.rename(file.path, to: target)
                }
                if source !== self { source.refresh() }
            }
        }
    }

    private static func settle(_ transfer: FileTransfer) async -> Bool {
        while transfer.isActive { try? await Task.sleep(for: .milliseconds(200)) }
        return transfer.state == .finished
    }

    fileprivate func relayUpload(_ url: URL, to folder: String, from source: String) -> FileTransfer? {
        guard let ready = readyConnection() else { return nil }
        let transfer = FileTransfer(upload: url, to: .remote(folder), expectedRoute: ready.expectedRoute)
        transfer.destinationText = "从“\(source)”复制到 \(folder)"
        enqueue([transfer])
        return transfer
    }

    /// Connects (without a window) and waits until ready, a password is needed or it failed.
    func connectAndWait(timeout: Duration = .seconds(45)) async -> Bool {
        if phase == .ready { return true }
        if phase == .idle || { if case .failed = phase { return true } else { return false } }() { connect(automatic: true) }
        let deadline = ContinuousClock.now + timeout
        while ContinuousClock.now < deadline {
            switch phase {
            case .ready: return true
            case .needsPassword, .failed: return false
            case .idle, .connecting: try? await Task.sleep(for: .milliseconds(200))
            }
        }
        return false
    }

    // MARK: Folder sync

    /// Scans both sides and returns what a sync would do.
    func planSync(local: URL, remote: String, direction: FolderSync.Direction, deleteExtra: Bool,
                  useGitIgnore: Bool) async -> Result<FolderSync, ToolError> {
        guard let ready = readyConnection() else { return .failure(.failed("没有连接")) }
        let client = ready.transport.client
        let home = FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path
        if deleteExtra {
            let targetIsRisky = direction == .upload ? (remote == "/" || remote == self.home)
                                                     : (local.standardizedFileURL.path == "/" || local.standardizedFileURL.path == home)
            if targetIsRisky {
                return .failure(.failed("目标是根目录或个人文件夹本身时，不能删除多出来的文件。请选一个子文件夹。"))
            }
        }
        do {
            var ignore = GitIgnore.empty
            if useGitIgnore {
                switch direction {
                case .upload:
                    if let text = try? String(contentsOf: local.appendingPathComponent(".gitignore"), encoding: .utf8) {
                        ignore = GitIgnore(text)
                    }
                case .download:
                    if let (data, _) = try? await client.readPrefix(RemotePath.join(remote, ".gitignore"), limit: 1 << 20) {
                        ignore = GitIgnore(String(decoding: data, as: UTF8.self))
                    }
                }
            }
            let localTree = try await Task.detached { [ignore] in try SyncTree.local(local, ignore: ignore) }.value
            let remoteTree = try await client.syncTree(remote, ignore: ignore)
            let plan = direction == .upload
                ? FolderSync(direction: .upload, source: localTree, target: remoteTree, deleteExtra: deleteExtra)
                : FolderSync(direction: .download, source: remoteTree, target: localTree, deleteExtra: deleteExtra)
            return .success(plan)
        } catch {
            return .failure(.failed(error.localizedDescription))
        }
    }

    /// The sheet's preview and its "开始同步" button are the confirmation, also in root mode.
    func runSync(_ plan: FolderSync, local: URL, remote: String, update: @escaping @MainActor (SyncState) -> Void) {
        guard let ready = readyConnection() else { return }
        let total = plan.items.count
        update(.running(done: 0, total: total))
        Task {
            do {
                try await plan.run(client: ready.transport.client, local: local, remote: remote, meter: TransferMeter(),
                                   progress: { done in Task { @MainActor in update(.running(done: done, total: total)) } })
                update(.finished("已同步 \(total) 项"))
                noteActivity("同步文件夹", "\(local.path) ↔ \(remote)（\(total) 项）")
            } catch {
                noteActivity("同步文件夹", "\(local.path) ↔ \(remote)", ok: false)
                update(.failed(error.localizedDescription))
            }
            if path == remote || RemotePath.parent(of: remote) == path { await load(path) }
        }
    }
}

// MARK: 操作记录

extension FileBrowserModel {
    /// Writes a file operation to 操作记录 under this connection's name (root mode noted).
    func noteActivity(_ action: String, _ detail: String, ok: Bool = true) {
        ActivityRecorder.shared.record(.files, host: profile?.name ?? "", rootMode ? action + "（root）" : action,
                                       detail: detail, ok: ok)
    }
}
