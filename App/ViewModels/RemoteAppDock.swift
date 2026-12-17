import AppKit
import SoleilCore
import OSLog

@MainActor
final class RemoteAppDock {
    static let preferenceKey = "showsRemoteAppsSeparatelyInDock"
    static var enabled: Bool { UserDefaults.standard.object(forKey: preferenceKey) as? Bool ?? true }

    private struct Entry {
        let spec: DockProxyBundles.Spec
        let group: RemoteAppWindowGroup
        var pid: pid_t?
        var lastPing: UInt64 = 0
    }

    private weak var coordinator: SessionCoordinator?
    private var server: DockProxyServer?
    private var bootstrap: Task<Void, Never>?
    private var legacy: [pid_t: DockProxyBundles.KnownProcess] = [:]
    private var exits: [DockProxyIdentity: (DockIPC.ExitReason, UInt64)] = [:]
    private var nextStart: [DockProxyIdentity: UInt64] = [:]
    private var isCleaningIcons = false
    private var trayAssets: [DockProxyIdentity: String] = [:]
    private var publishedTray: [UUID: [RemoteAppTrayGroup]] = [:]
    private let logger = Logger(subsystem: "io.github.leoing7.soleil", category: "RemoteApp")
    private var entries: [DockProxyIdentity: Entry] = [:]
    private var running: [DockProxyIdentity: NSRunningApplication] = [:]
    private var materializing: [DockProxyIdentity: Task<Void, Never>] = [:]
    private var refreshes: [UUID: Task<Void, Never>] = [:]
    private var heartbeats: [UUID: Task<Void, Never>] = [:]
    private var pendingOpen: [DockProxyIdentity: UInt64] = [:]
    private var mostRecentActivation: UInt64 = 0

    init(coordinator: SessionCoordinator) {
        self.coordinator = coordinator
        let known = NSWorkspace.shared.runningApplications.compactMap { app -> DockProxyBundles.KnownProcess? in
            guard let bundleID = app.bundleIdentifier, let path = app.bundleURL,
                  let profile = UUID(uuidString: path.deletingLastPathComponent().lastPathComponent),
                  let launchDate = app.launchDate else { return nil }
            let id = DockProxyIdentity(profileID: profile, bundleID: bundleID)
            guard id.isValid else { return nil }
            return .init(id: id, pid: app.processIdentifier, launchDate: launchDate)
        }
        let host = Bundle.main.bundlePath
        bootstrap = Task { [weak self] in
            let oldPeers = await Task.detached(priority: .utility) { () -> [pid_t: DockProxyBundles.KnownProcess] in
                let snapshot = DockProxyBundles.snapshotLegacy(known)
                for existing in DockProxyBundles.installed(at: DockProxyBundles.root) {
                    do {
                        _ = try DockProxyBundles.materialize(existing.spec, template: DockProxyBundles.template,
                                                            root: DockProxyBundles.root, hostPath: host)
                    } catch {
                        Logger(subsystem: "io.github.leoing7.soleil", category: "RemoteApp")
                            .error("Installed Dock proxy update failed: \(error.localizedDescription, privacy: .private)")
                    }
                }
                return snapshot
            }.value
            guard let self else { return }
            self.legacy = oldPeers
            self.server = DockProxyServer(
                handle: { [weak self] request, peer in
                    self?.handle(request, peer: peer) ?? .init(windows: [], reason: .disconnected)
                },
                handleLegacy: { [weak self] request, pid in self?.handleLegacy(request, pid: pid) == true })
            self.settingsChanged()
        }
    }

    func changed(_ profileID: UUID) {
        guard server != nil, Self.enabled, !isCleaningIcons, refreshes[profileID] == nil else { return }
        refreshes[profileID] = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            self?.refreshes[profileID] = nil
            self?.refresh(profileID)
        }
    }

    func stop(_ profileID: UUID) { stop(profileID, reason: .disconnected) }

    private func stop(_ profileID: UUID, reason: DockIPC.ExitReason) {
        publishedTray[profileID] = nil
        refreshes.removeValue(forKey: profileID)?.cancel()
        heartbeats.removeValue(forKey: profileID)?.cancel()
        for id in entries.keys.filter({ $0.profileID == profileID }) { remove(id, reason: reason) }
        // A disconnected engine has no application policy to restore. The
        // live preference toggle is best-effort if the session ends concurrently.
        if reason != .disconnected, let control = coordinator?.remoteAppControl(for: profileID) {
            Task { try? await control.send(.railDockManaged(false), timeout: .seconds(1)) }
        }
    }

    func settingsChanged() {
        guard let coordinator else { return }
        for profile in coordinator.libraryProfiles where coordinator.remoteApp(of: profile.id) != nil {
            if Self.enabled { changed(profile.id) } else { stop(profile.id, reason: .disabled) }
        }
    }

    private func refresh(_ profileID: UUID) {
        guard Self.enabled, let coordinator, !coordinator.isDocumentSession(profileID),
              coordinator.remoteAppControl(for: profileID) != nil,
              let windows = coordinator.remoteAppWindows[profileID],
              let profile = coordinator.libraryProfiles.first(where: { $0.id == profileID }) else { return }
        let groups = windows.groups(deviceName: profile.name, programs: profile.remoteApps).prefix(24)
        let identities = Set(groups.map { DockProxyIdentity(profileID: profileID, bundleID: $0.bundleIdentifier(for: profileID)) })
        for id in entries.keys.filter({ $0.profileID == profileID && !identities.contains($0) }) { remove(id, reason: .noWindows) }
        for group in groups {
            let id = DockProxyIdentity(profileID: profileID, bundleID: group.bundleIdentifier(for: profileID))
            if let previous = entries[id] {
                entries[id] = Entry(spec: previous.spec, group: group, pid: previous.pid, lastPing: previous.lastPing)
                continue
            }
            let scanned = profile.remoteApps.first(where: { $0.id == group.programID })?.icon
            let remote = group.key == "device" ? nil : windows.icon(for: group)
            let icon = DockProxyBundles.icon(remote, scanned: scanned, deviceIcon: profile.iconID)
            let spec = DockProxyBundles.Spec(id: id, name: group.name, programID: group.programID, icon: icon)
            entries[id] = Entry(spec: spec, group: group)
            exits[id] = nil
            start(spec)
        }
        publishTrayGroups(profileID)
        if heartbeats[profileID] == nil && !identities.isEmpty {
            heartbeats[profileID] = Task { [weak self] in
                while !Task.isCancelled, self?.keepDockManaged(profileID) == true {
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                }
                self?.heartbeats[profileID] = nil
            }
        }
    }

    private func publishTrayGroups(_ profileID: UUID) {
        let groups = entries.filter { $0.key.profileID == profileID }.sorted { $0.key.bundleID < $1.key.bundleID }
            .map { id, entry in
                RemoteAppTrayGroup(key: entry.group.key, name: entry.spec.name, iconPath: trayAssets[id],
                                   windows: entry.group.windows.map(\.id))
            }
        guard publishedTray[profileID] != groups, let control = coordinator?.remoteAppControl(for: profileID) else { return }
        publishedTray[profileID] = groups
        Task { [weak self] in
            do { try await control.send(.railTrayGroups(groups), timeout: .seconds(1)) }
            catch {
                if self?.publishedTray[profileID] == groups { self?.publishedTray[profileID] = nil }
            }
        }
    }

    private func keepDockManaged(_ profileID: UUID) -> Bool {
        publishTrayGroups(profileID)
        let entriesForDevice = entries.filter { $0.key.profileID == profileID }
        let now = DockIPC.now
        exits = exits.filter { now < $0.value.1 }
        for (identity, entry) in entriesForDevice where running[identity]?.isTerminated != false && materializing[identity] == nil {
            if let app = running.removeValue(forKey: identity) {
                logger.debug("Dock proxy PID \(app.processIdentifier) exited: connectionLost")
            }
            if now >= (nextStart[identity] ?? 0) { start(entry.spec) }
        }
        let available = entriesForDevice.allSatisfy {
            let ping = $0.value.lastPing
            return ping > 0 && now >= ping && now - ping < 5_000_000_000
        }
        let managed = Self.enabled && !entriesForDevice.isEmpty && available
        if let control = coordinator?.remoteAppControl(for: profileID) {
            Task { try? await control.send(.railDockManaged(managed), timeout: .milliseconds(700)) }
        }
        return !entriesForDevice.isEmpty
    }

    private func start(_ spec: DockProxyBundles.Spec) {
        let id = spec.id
        nextStart[id] = DockIPC.now + 3_000_000_000
        let template = DockProxyBundles.template
        let root = DockProxyBundles.root
        let hostPath = Bundle.main.bundlePath
        materializing[id] = Task { [weak self] in
            defer { if !Task.isCancelled { self?.materializing[id] = nil } }
            do {
                let bundle = try await Task.detached(priority: .utility) {
                    try DockProxyBundles.materialize(spec, template: template, root: root, hostPath: hostPath)
                }.value
                guard !Task.isCancelled, let self, self.entries[id]?.spec == spec else { return }
                self.trayAssets[id] = spec.icon == nil ? nil : bundle.appending(path: "Contents/Resources/RemoteApp.icns").path
                self.publishTrayGroups(id.profileID)
                let options = NSWorkspace.OpenConfiguration()
                options.activates = false
                options.arguments = ["--background"]
                options.addsToRecentItems = false
                let app = try await NSWorkspace.shared.openApplication(at: bundle, configuration: options)
                guard !Task.isCancelled, self.entries[id]?.spec == spec else { app.terminate(); return }
                self.running[id] = app
            } catch {
                Logger(subsystem: "io.github.leoing7.soleil", category: "RemoteApp")
                    .error("Could not start a Dock proxy: \(error.localizedDescription, privacy: .private)")
            }
        }
    }

    private func remove(_ identity: DockProxyIdentity, reason: DockIPC.ExitReason) {
        let entry = entries.removeValue(forKey: identity)
        materializing.removeValue(forKey: identity)?.cancel()
        nextStart[identity] = nil
        trayAssets[identity] = nil
        exits[identity] = (reason, DockIPC.now + 5_000_000_000)
        let process = running.removeValue(forKey: identity)
        if let pid = process?.processIdentifier ?? entry?.pid {
            logger.debug("Dock proxy PID \(pid) stopping: \(reason.rawValue, privacy: .public)")
        }
        if let process {
            Task {
                try? await Task.sleep(for: .milliseconds(1250))
                if !process.isTerminated { process.terminate() }
            }
        }
    }

    private func handle(_ request: DockIPC.Request, peer: DockProxyBundles.Peer) -> DockIPC.Reply {
        if request.action == .exiting {
            let reason = exits[request.proxy]?.0 ?? request.reason ?? .userQuit
            logger.debug("Dock proxy PID \(peer.pid) exited: \(reason.rawValue, privacy: .public)")
            if running[request.proxy]?.processIdentifier == peer.pid { running[request.proxy] = nil }
            if reason.suppressesRestart, entries[request.proxy]?.pid == peer.pid {
                nextStart[request.proxy] = UInt64.max
            }
            return DockIPC.Reply(windows: [], reason: reason)
        }
        guard Self.enabled else { return .init(windows: [], reason: .disabled) }
        let identity = request.proxy
        let profileID = identity.profileID
        let now = DockIPC.now
        if request.action == .status {
            guard entries[identity] != nil else {
                if let deadline = pendingOpen[identity], now < deadline { return DockIPC.Reply(windows: []) }
                pendingOpen[identity] = nil
                return .init(windows: [], reason: exits[identity]?.0 ?? .noWindows)
            }
            entries[identity]?.pid = peer.pid
            entries[identity]?.lastPing = now
            let windows = entries[identity]?.group.windows.prefix(36).map {
                DockIPC.Window(id: $0.id, title: String($0.title.prefix(70)))
            } ?? []
            return DockIPC.Reply(windows: windows, enginePID: coordinator?.engineProcessID(for: profileID))
        }
        guard let sent = request.sentAt,
              let deadline = RemoteAppDockRequest.activationDeadline(sent: sent, now: now, after: mostRecentActivation,
                   requestingPID: peer.pid, activePID: NSWorkspace.shared.frontmostApplication?.processIdentifier)
        else { return .init(windows: []) }
        mostRecentActivation = sent
        guard let entry = entries[identity] else {
            if request.action == .activate, openPinned(identity, peer: peer) { return DockIPC.Reply(windows: []) }
            return .init(windows: [], reason: exits[identity]?.0 ?? .noWindows)
        }
        guard request.action == .activate || request.window != nil,
              let target = request.window ?? entry.group.windows.first?.id,
              entry.group.windows.contains(where: { $0.id == target }),
              let control = coordinator?.remoteAppControl(for: profileID) else { return .init(windows: []) }
        let command: EngineControlCommand = request.action == .window
            ? .railActivateWindow(window: target, proxyPID: peer.pid, deadlineNS: deadline)
            : .railActivateApp(group: entry.group.key, window: target, proxyPID: peer.pid, deadlineNS: deadline)
        Task { try? await control.send(command, timeout: .milliseconds(600)) }
        return DockIPC.Reply(windows: [])
    }

    private func openPinned(_ identity: DockProxyIdentity, peer: DockProxyBundles.Peer) -> Bool {
        guard let coordinator, let programID = peer.programID,
              let profile = coordinator.libraryProfiles.first(where: { $0.id == identity.profileID }),
              let program = profile.remoteApps.first(where: { $0.id == programID }),
              (pendingOpen[identity] ?? 0) <= DockIPC.now else { return false }
        pendingOpen[identity] = DockIPC.now + 25_000_000_000
        coordinator.openRemoteApp(program, on: profile.id)
        return true
    }

    private func handleLegacy(_ request: DockIPC.Request, pid: pid_t) -> Bool {
        guard let old = legacy[pid], old.id == request.proxy,
              let process = NSRunningApplication(processIdentifier: pid),
              process.launchDate == old.launchDate,
              let bundle = DockProxyBundles.managedBundle(of: pid, for: old.id)
        else { return false }
        legacy[pid] = nil
        let active = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        let shouldOpen = active && (request.action == .activate || request.action == .window)
        logger.debug("Dock proxy PID \(pid) is being replaced: versionTooOld")
        Task {
            // Give protocol-aware proxies time to receive the reason and exit.
            try? await Task.sleep(for: .milliseconds(150))
            let reopen = shouldOpen && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
            if !process.isTerminated { process.terminate() }
            if reopen {
                // Reopen the validated new bundle only for a click on the old frontmost proxy.
                let options = NSWorkspace.OpenConfiguration()
                options.activates = true
                options.createsNewApplicationInstance = true
                options.addsToRecentItems = false
                _ = try? await NSWorkspace.shared.openApplication(at: bundle, configuration: options)
            }
        }
        return true
    }

    func acceptColdURL(_ url: URL, sender: NSRunningApplication?) {
        guard Self.enabled, let request = RemoteAppDockRequest.Launch(url: url),
              let sender, let bundleID = sender.bundleIdentifier, let coordinator else { return }
        let identity = DockProxyIdentity(profileID: request.profileID, bundleID: bundleID)
        let pid = sender.processIdentifier
        Task { [weak self] in
            await self?.bootstrap?.value
            guard let self, Self.enabled,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
            let peer = await Task.detached { DockProxyBundles.peer(pid, for: identity) }.value
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
            guard let peer else {
                _ = self.handleLegacy(.init(proxy: identity, action: .activate), pid: pid)
                return
            }
            guard peer.programID == request.programID,
                  coordinator.remoteAppControl(for: request.profileID) == nil else { return }
            _ = self.openPinned(identity, peer: peer)
        }
    }

    func clearInstalledIcons() {
        guard !isCleaningIcons else { return }
        isCleaningIcons = true
        let pending = Array(materializing.values)
        for profile in Set(entries.keys.map(\.profileID)) { stop(profile, reason: .disabled) }
        Task {
            defer { isCleaningIcons = false }
            await bootstrap?.value
            for task in pending { await task.value }
            await Task.detached(priority: .utility) {
                for installed in DockProxyBundles.installed(at: DockProxyBundles.root) {
                    do { try FileManager.default.removeItem(at: installed.bundle) }
                    catch {
                        Logger(subsystem: "io.github.leoing7.soleil", category: "RemoteApp")
                            .error("Could not remove Dock proxy: \(error.localizedDescription, privacy: .private)")
                    }
                }
            }.value
        }
    }
}
