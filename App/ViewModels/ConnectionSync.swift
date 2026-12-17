import Foundation
import SoleilCore
import Observation

/// Keeps a copy of the device list in iCloud Drive,
/// `~/Library/Mobile Documents/com~apple~CloudDocs/Soleil/connections.json`.
///
/// The local `connections.json` stays as this Mac's copy (it opens at once and works
/// offline). Every save, and every change another Mac makes, runs one coordinated write:
/// read the iCloud copy and its conflict versions, merge newest-wins per device, write the
/// result back if it differs, then resolve the conflict versions. Passwords never sync.
@Observable
@MainActor
final class ConnectionSync {
    static let enabledKey = "syncConnectionsWithICloud"

    static var driveFolder: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Mobile Documents/com~apple~CloudDocs", isDirectory: true)
    }

    static var fileURL: URL {
        driveFolder.appendingPathComponent("Soleil", isDirectory: true).appendingPathComponent("connections.json")
    }

    /// iCloud Drive is turned on for this Mac's account.
    static var isDriveAvailable: Bool {
        var isDirectory: ObjCBool = false
        return FileManager.default.fileExists(atPath: driveFolder.path, isDirectory: &isDirectory) && isDirectory.boolValue
    }

    static var isEnabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    private(set) var isActive = false
    private(set) var isSyncing = false
    private(set) var lastSynced: Date?
    private(set) var error: String?

    @ObservationIgnored private let library: DeviceListViewModel
    @ObservationIgnored private var presenter: Presenter?
    @ObservationIgnored private var needsAnotherPass = false
    @ObservationIgnored private let queue = DispatchQueue(label: "io.github.leoing7.soleil.icloud-sync")

    init(library: DeviceListViewModel) {
        self.library = library
    }

    /// At launch, after `library.load()`.
    func startIfEnabled() {
        if Self.isEnabled { start() }
    }

    /// Turns syncing on: merges this Mac's devices with the iCloud copy.
    func start() {
        guard !isActive else { return }
        guard Self.isDriveAvailable else {
            error = "这台 Mac 没有打开 iCloud 云盘（系统设置 › Apple 账户 › iCloud › iCloud 云盘）。"
            return
        }
        guard library.canSave else {
            error = "连接配置当前是只读的，不能同步。"
            return
        }
        error = nil
        isActive = true
        let presenter = Presenter(url: Self.fileURL) { [weak self] in
            Task { @MainActor in self?.sync() }
        }
        NSFileCoordinator.addFilePresenter(presenter)
        self.presenter = presenter
        library.onSave = { [weak self] _ in self?.sync() }
        sync()
    }

    /// Turns syncing off. The iCloud copy stays for the other Macs; this Mac keeps its own.
    func stop() {
        if let presenter { NSFileCoordinator.removeFilePresenter(presenter) }
        presenter = nil
        library.onSave = nil
        isActive = false
        error = nil
    }

    /// One coordinated pass; a request while one runs queues one more pass.
    func sync() {
        guard isActive, let presenter else { return }
        guard !isSyncing else {
            needsAnotherPass = true
            return
        }
        isSyncing = true
        let snapshot = library.snapshot
        let url = Self.fileURL
        queue.async { [weak self] in
            let result = Result { try Self.coordinatedMerge(snapshot, at: url, presenter: presenter) }
            Task { @MainActor in self?.finish(result) }
        }
    }

    private func finish(_ result: Result<ConnectionLibrary, any Error>) {
        isSyncing = false
        switch result {
        case .success(let merged):
            error = nil
            lastSynced = Date()
            library.merge(merged)
        case .failure(let failure):
            if let storeError = failure as? ConnectionStoreError, case .unsupportedSchema = storeError {
                error = "iCloud 里的设备列表来自更新版本的 Soleil，已暂停同步。请先更新这台 Mac 上的 Soleil。"
                stop()
                return
            }
            error = "同步失败：\(failure.localizedDescription)"
        }
        if needsAnotherPass {
            needsAnotherPass = false
            sync()
        }
    }

    /// Runs on `queue`. Returns what the iCloud copy holds afterwards.
    private nonisolated static func coordinatedMerge(_ snapshot: ConnectionLibrary, at url: URL,
                                                     presenter: NSFilePresenter) throws -> ConnectionLibrary {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        // A copy evicted from this Mac downloads first; the coordinated read waits for it.
        try? FileManager.default.startDownloadingUbiquitousItem(at: url)
        let coordinator = NSFileCoordinator(filePresenter: presenter)
        var coordinationError: NSError?
        var outcome: Result<ConnectionLibrary, any Error> = .success(snapshot)
        coordinator.coordinate(writingItemAt: url, options: .forMerging, error: &coordinationError) { target in
            outcome = Result {
                var cloud: ConnectionLibrary?
                if FileManager.default.fileExists(atPath: target.path) {
                    cloud = try ConnectionLibrary.decode(Data(contentsOf: target))
                }
                let conflicts = NSFileVersion.unresolvedConflictVersionsOfItem(at: target) ?? []
                var merged = snapshot.merged(with: cloud ?? ConnectionLibrary())
                for version in conflicts {
                    if let data = try? Data(contentsOf: version.url), let other = try? ConnectionLibrary.decode(data) {
                        merged = merged.merged(with: other)
                    }
                }
                if merged != cloud {
                    try merged.encoded().write(to: target, options: [.atomic])
                }
                if !conflicts.isEmpty {
                    for version in conflicts { version.isResolved = true }
                    try? NSFileVersion.removeOtherVersionsOfItem(at: target)
                }
                return merged
            }
        }
        if let coordinationError { throw coordinationError }
        return try outcome.get()
    }
}

/// Hears about changes made by other Macs (through iCloud) to the synced file.
private final class Presenter: NSObject, NSFilePresenter, @unchecked Sendable {
    let presentedItemURL: URL?
    let presentedItemOperationQueue: OperationQueue
    private let changed: @Sendable () -> Void

    init(url: URL, changed: @escaping @Sendable () -> Void) {
        presentedItemURL = url
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        presentedItemOperationQueue = queue
        self.changed = changed
    }

    func presentedItemDidChange() { changed() }

    func presentedItemDidGain(_ version: NSFileVersion) { changed() }

    func presentedItemDidResolveConflict(_ version: NSFileVersion) { changed() }

    func accommodatePresentedItemDeletion(completionHandler: @escaping @Sendable ((any Error)?) -> Void) {
        completionHandler(nil)
        changed()
    }
}
