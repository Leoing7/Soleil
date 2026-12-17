import AppKit
import SoleilCore

/// Copied text and files between the Mac and a Mac server over the device's SSH login (the session
/// tunnel's when it runs, else the host model's own, never prompting), for devices whose
/// clipboard goes over SSH (`usesSSHClipboard`; their RDP clipboard is off).
/// When a session's window comes to the front the Mac's text goes to the server; when it
/// leaves the front the server's text comes back, if the server's pasteboard changed since
/// Soleil last saw it. Nothing runs on the server in between.
@MainActor
final class SSHClipboardBridge {
    private enum Work {
        /// `send`: the Mac's text may go to the server; otherwise only the server is looked at.
        case push(send: Bool)
        /// `changeCount`: the Mac pasteboard when the window left the front.
        case pull(changeCount: Int)
    }

    private enum Failure: Error {
        case notMac, unavailable, tooLarge
    }

    private struct Link {
        let pid: pid_t
        var state = SSHClipboard.State()
        /// One piece of work runs at a time; only the latest waiting one is kept (a dropped push
        /// is retried at the next activation, a dropped pull at the next deactivation).
        var running = false
        var queued: Work?
        /// After a failure nothing is tried for a while, so switching windows while the server
        /// is unreachable does not stack logins.
        var pausedUntil: Date?
        var notified = false
        /// The Mac pasteboard when the session was first seen: files copied before it may be
        /// old, so they go only when small (`earlierFileLimit`); copying them again sends any size.
        let filesBefore = NSPasteboard.general.changeCount
    }

    private static let pauseAfterFailure: TimeInterval = 30

    private let coordinator: SessionCoordinator
    private let hosts: RemoteHosts
    private var links: [UUID: Link] = [:]
    private var observers: [NSObjectProtocol] = []

    init(coordinator: SessionCoordinator, hosts: RemoteHosts) {
        self.coordinator = coordinator
        self.hosts = hosts
    }

    func start() {
        let center = NSWorkspace.shared.notificationCenter
        observers = [
            center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil,
                               queue: .main) { [weak self] note in
                let pid = Self.pid(note)
                MainActor.assumeIsolated { self?.activated(pid) }
            },
            center.addObserver(forName: NSWorkspace.didDeactivateApplicationNotification, object: nil,
                               queue: .main) { [weak self] note in
                let pid = Self.pid(note)
                MainActor.assumeIsolated { self?.deactivated(pid) }
            },
        ]
    }

    private nonisolated static func pid(_ note: Notification) -> pid_t? {
        (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier
    }

    /// The session behind an engine process whose clipboard goes over SSH.
    private func session(_ pid: pid_t?) -> (id: UUID, profile: ConnectionProfile)? {
        guard let pid, let id = coordinator.profileID(forEngineProcess: pid),
              let profile = coordinator.activeLaunchProfile(for: id), profile.usesSSHClipboard,
              coordinator.hasEstablishedEngine(for: id) else { return nil }
        if links[id]?.pid != pid { links[id] = Link(pid: pid) }
        links = links.filter { $0.key == id || coordinator.profileID(forEngineProcess: $0.value.pid) == $0.key }
        return (id, profile)
    }

    private func activated(_ pid: pid_t?) {
        guard let session = session(pid) else { return }
        let clipboard = session.profile.devices.clipboard
        guard clipboard.allowsToRemote || clipboard.allowsToLocal else { return }
        schedule(.push(send: clipboard.allowsToRemote), for: session.id, name: session.profile.name)
    }

    private func deactivated(_ pid: pid_t?) {
        guard let session = session(pid), session.profile.devices.clipboard.allowsToLocal else { return }
        schedule(.pull(changeCount: NSPasteboard.general.changeCount), for: session.id, name: session.profile.name)
    }

    private func schedule(_ work: Work, for id: UUID, name: String) {
        guard links[id] != nil else { return }
        if let until = links[id]?.pausedUntil, until > Date() { return }
        if links[id]?.running == true {
            links[id]?.queued = work
            return
        }
        links[id]?.running = true
        Task { @MainActor [weak self] in
            var next: Work? = work
            while let current = next, let self, self.links[id] != nil {
                await self.perform(current, for: id, name: name)
                next = self.links[id]?.queued
                self.links[id]?.queued = nil
            }
            self?.links[id]?.running = false
        }
    }

    private func perform(_ work: Work, for id: UUID, name: String) async {
        let options = coordinator.activeLaunchProfile(for: id)?.devices
        switch work {
        case .push(let send):
            let board = NSPasteboard.general
            let changeCount = board.changeCount
            let types = board.types?.map(\.rawValue) ?? []
            let files = Self.fileURLs(on: board)
            if send, !files.isEmpty {
                // A file's text on the pasteboard is only its name: files go as files or not at all.
                if links[id]?.state.filesToPush(changeCount: changeCount, types: types) == true {
                    if options?.effectiveFilePaste.allowsToRemote == true {
                        let earlier = changeCount == links[id]?.filesBefore
                        await pushFiles(files, changeCount: changeCount, for: id, name: name,
                                        limit: earlier ? Self.earlierFileLimit : SSHClipboard.fileLimit,
                                        quiet: earlier)
                    } else {
                        links[id]?.state.skip(changeCount: changeCount)
                    }
                }
            } else if send, let text = links[id]?.state.textToPush(changeCount: changeCount, types: types,
                                                                    text: board.string(forType: .string)) {
                switch await run(id, SSHClipboard.pushScript, input: Data(text.utf8)) {
                case .success(let output):
                    links[id]?.state.pushed(text, changeCount: changeCount,
                                            serverChangeCount: SSHClipboard.changeCount(output))
                case .failure(let failure): failed(failure, for: id, name: name)
                }
                return
            }
            // Nothing sent: look at the server once, so its old copy is never taken for a new
            // one when the window leaves.
            if links[id]?.state.needsServerBaseline == true, (links[id]?.pausedUntil ?? .distantPast) <= Date(),
               case .success(let data) = await run(id, SSHClipboard.pullScript, outputLimit: Self.probeLimit),
               let probe = SSHClipboard.Probe(data) {
                _ = links[id]?.state.take(probe)
            }
        case .pull(let changeCount):
            let probe: SSHClipboard.Probe
            switch await run(id, SSHClipboard.pullScript, outputLimit: Self.probeLimit) {
            case .success(let output):
                guard let found = SSHClipboard.Probe(output) else { return }
                probe = found
            case .failure(.tooLarge):
                // The server's text is past 2 MB: it stays there, and the login is fine.
                return
            case .failure(let failure):
                failed(failure, for: id, name: name)
                return
            }
            let pulled: SSHClipboard.State.Pulled = links[id]?.state.take(probe) ?? .nothing
            switch pulled {
            case .text(let text):
                let board = NSPasteboard.general
                // Something copied on the Mac meanwhile wins over the server's copy.
                guard board.changeCount == changeCount else { return }
                board.clearContents()
                board.setString(text, forType: .string)
                links[id]?.state.wrote(changeCount: board.changeCount)
            case .files:
                guard options?.effectiveFilePaste.allowsToLocal == true else { return }
                await pullFiles(changeCount: changeCount, for: id, name: name)
            case .nothing:
                return
            }
        }
    }

    private static let probeLimit = SSHClipboard.textLimit + 128
    /// Files already copied when the session was first seen go on their own only up to this size.
    private static let earlierFileLimit = 64 * 1024 * 1024
    private static let fileTimeout: Duration = .seconds(600)

    private static func fileURLs(on board: NSPasteboard) -> [URL] {
        (board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
    }

    private func pushFiles(_ files: [URL], changeCount: Int, for id: UUID, name: String,
                           limit: Int, quiet: Bool) async {
        let archive: Data
        do {
            archive = try await ClipboardArchive.pack(files, limit: limit)
        } catch {
            links[id]?.state.skip(changeCount: changeCount)
            if error == .tooLarge, !quiet { notifyTooLarge(for: id, name: name) }
            return
        }
        switch await run(id, SSHClipboard.pushFilesScript, input: archive, timeout: Self.fileTimeout) {
        case .success(let output):
            links[id]?.state.pushedFiles(changeCount: changeCount, serverChangeCount: SSHClipboard.changeCount(output))
        case .failure(.tooLarge):
            links[id]?.state.skip(changeCount: changeCount)
        case .failure(let failure):
            failed(failure, for: id, name: name)
        }
    }

    private func pullFiles(changeCount: Int, for id: UUID, name: String) async {
        let archive: Data
        switch await run(id, SSHClipboard.pullFilesScript, timeout: Self.fileTimeout,
                         outputLimit: SSHClipboard.fileLimit) {
        case .success(let output): archive = output
        case .failure(.tooLarge):
            notifyTooLarge(for: id, name: name)
            return
        case .failure:
            // The login just worked for the probe: the files changed or vanished meanwhile.
            return
        }
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Soleil/Clipboard", isDirectory: true)
        guard let folder = try? ClipboardArchive.freshFolder(in: base),
              let items = try? await ClipboardArchive.unpack(archive, into: folder) else { return }
        ClipboardArchive.markDownloaded(items)
        let board = NSPasteboard.general
        guard board.changeCount == changeCount else { return }
        board.clearContents()
        board.writeObjects(items as [NSURL])
        links[id]?.state.wrote(changeCount: board.changeCount)
    }

    private func notifyTooLarge(for id: UUID, name: String) {
        AppNotifications.shared.post(.sshClipboard, title: "文件没有同步",
                                     body: "复制的文件超过 512 MB，没有经“\(name)”的剪贴板同步。可以用文件窗口传。",
                                     replacing: id)
    }

    /// Runs a clipboard script once the SSH server is known to be a Mac (detected on first use).
    private func run(_ id: UUID, _ script: RemoteScript, input: Data? = nil, timeout: Duration = .seconds(5),
                     outputLimit: Int = RemoteCommandRunner.defaultOutputLimit) async -> Result<Data, Failure> {
        let model = hosts.model(for: id)
        guard let system = try? await model.remoteSystem(unattended: true) else { return .failure(.unavailable) }
        guard system == .macOS else { return .failure(.notMac) }
        do {
            let output = try await model.run(script, input: input, timeout: timeout,
                                             outputLimit: outputLimit, unattended: true)
            return output.succeeded ? .success(output.stdout) : .failure(.unavailable)
        } catch {
            if case .command(.outputTooLarge) = error { return .failure(.tooLarge) }
            return .failure(.unavailable)
        }
    }

    private func failed(_ failure: Failure, for id: UUID, name: String) {
        guard links[id] != nil else { return }
        links[id]?.pausedUntil = Date().addingTimeInterval(Self.pauseAfterFailure)
        links[id]?.queued = nil
        guard links[id]?.notified == false else { return }
        links[id]?.notified = true
        let body = switch failure {
        case .notMac: "“\(name)”的 SSH 服务器不是 Mac，剪贴板没有同步。"
        case .tooLarge: "剪贴板的内容太大，没有经“\(name)”同步。"
        case .unavailable: "无法在后台登录“\(name)”的 SSH，剪贴板没有同步。"
        }
        AppNotifications.shared.post(.sshClipboard, title: "剪贴板没有同步", body: body, replacing: id)
    }
}
