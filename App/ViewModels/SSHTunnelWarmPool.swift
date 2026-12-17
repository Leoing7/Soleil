import AppKit
import SoleilCore

@MainActor
final class SSHTunnelWarmPool {
    @MainActor
    private final class Entry {
        let key: SSHTunnelReuseKey
        let tunnel: SSHTunnel
        let warmed: Bool
        let revision: SSHTunnelReuseRevision
        let insertedAt = ContinuousClock.now
        var ready: Task<Bool, Never>?
        var expiry: Task<Void, Never>?

        init(key: SSHTunnelReuseKey, tunnel: SSHTunnel, warmed: Bool, revision: SSHTunnelReuseRevision) {
            self.key = key
            self.tunnel = tunnel
            self.warmed = warmed
            self.revision = revision
        }
    }

    private var entries: [UUID: Entry] = [:]
    private var delayed: [UUID: Task<Void, Never>] = [:]
    private var settingsTask: Task<Void, Never>?

    init() {
        settingsTask = Task { [weak self] in
            for await _ in NotificationCenter.default.notifications(named: UserDefaults.didChangeNotification) {
                guard let self else { return }
                self.applySettings()
            }
        }
    }

    isolated deinit {
        settingsTask?.cancel()
        stopAll()
    }

    func request(_ selection: SessionRouteSelection, delay: Duration, stillCurrent: @escaping @MainActor () -> Bool) {
        let id = selection.original.id
        guard AppSettings.prewarmSSHTunnels, NSApp.isActive, entries[id] == nil,
              SSHTunnelReuseKey(selection) != nil else { return }
        cancelDelay(for: id)
        delayed[id] = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, !Task.isCancelled else { return }
            self.delayed[id] = nil
            guard AppSettings.prewarmSSHTunnels, NSApp.isActive, stillCurrent() else { return }
            self.prewarm(selection)
        }
    }

    func cancelDelay(for id: UUID) {
        delayed.removeValue(forKey: id)?.cancel()
    }

    private func prewarm(_ selection: SessionRouteSelection) {
        let id = selection.original.id
        let port = SSHTunnelCommand.preferredLocalPort(for: id)
        guard entries[id] == nil, let key = SSHTunnelReuseKey(selection), SSHTunnel.isPortFree(port),
              SSHTunnelCommand.prewarmArguments(for: selection, localPort: port, controlPath: "/unused") != nil,
              let revision = SSHTunnelReuseRevision.capture(for: selection.actual) else { return }
        guard let directory = try? SSHTunnel.makePrivateDirectory() else { return }
        let path = directory.appendingPathComponent("c").path
        guard let arguments = SSHTunnelCommand.prewarmArguments(for: selection, localPort: port, controlPath: path)
        else {
            try? FileManager.default.removeItem(at: directory)
            return
        }
        let tunnel = SSHTunnel(arguments: arguments, environment: [
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C", "SSH_ASKPASS_REQUIRE": "never",
        ], localPort: port, controlPath: path, privateDirectory: directory, inheritEnvironment: false)
        do { try tunnel.start() } catch { return }
        let entry = Entry(key: key, tunnel: tunnel, warmed: true, revision: revision)
        entries[id] = entry
        watch(entry)
        scheduleExpiry(entry)
        entry.ready = Task { [weak self, weak entry] in
            guard let tunnel = entry?.tunnel else { return false }
            do {
                let deadline = ContinuousClock.now + .seconds(12)
                try await tunnel.waitUntilReady(timeout: .seconds(12))
                while tunnel.isRunning, !tunnel.hasOwnedControlSocket, ContinuousClock.now < deadline {
                    try await Task.sleep(for: .milliseconds(20))
                }
                guard tunnel.hasOwnedControlSocket else {
                    if let entry, self?.entries[id] === entry { self?.stop(id) }
                    return false
                }
            } catch {
                if let entry, self?.entries[id] === entry { self?.stop(id) }
                return false
            }
            guard !Task.isCancelled, let self, let entry, self.entries[id] === entry else { return false }
            entry.ready = nil
            return true
        }
    }

    func waitingTask(for selection: SessionRouteSelection) -> Task<Bool, Never>? {
        matchingEntry(for: selection)?.ready
    }

    func reusableTunnel(for selection: SessionRouteSelection) -> SSHTunnel? {
        guard let entry = matchingEntry(for: selection), entry.ready == nil else { return nil }
        return entry.tunnel
    }

    func take(for selection: SessionRouteSelection) -> (tunnel: SSHTunnel, revision: SSHTunnelReuseRevision)? {
        guard let entry = matchingEntry(for: selection), entry.ready == nil else { return nil }
        entries[entry.key.profileID] = nil
        entry.expiry?.cancel()
        return (entry.tunnel, entry.revision)
    }

    func retain(_ tunnel: SSHTunnel, for selection: SessionRouteSelection, revision: SSHTunnelReuseRevision?) -> Bool {
        guard AppSettings.sshTunnelRetentionMinutes > 0, let key = SSHTunnelReuseKey(selection),
              let revision, revision == SSHTunnelReuseRevision.capture(for: selection.actual),
              tunnel.isRunning, tunnel.hasOwnedControlSocket else {
            return false
        }
        stop(key.profileID)
        let entry = Entry(key: key, tunnel: tunnel, warmed: false, revision: revision)
        entries[key.profileID] = entry
        watch(entry)
        scheduleExpiry(entry)
        return true
    }

    func invalidateIfChanged(_ profile: ConnectionProfile) {
        let id = profile.id
        cancelDelay(for: id)
        guard let entry = entries[id] else { return }
        let choices = SessionRouteSelection.choices(for: profile).filter {
            profile.preferredRouteID == nil || $0.route?.id == profile.preferredRouteID
        }
        if !choices.contains(where: { SSHTunnelReuseKey($0) == entry.key }) { stop(id) }
    }

    func stop(_ id: UUID) {
        cancelDelay(for: id)
        guard let entry = entries.removeValue(forKey: id) else { return }
        entry.expiry?.cancel()
        entry.ready?.cancel()
        entry.tunnel.stop()
    }

    func stopAll() {
        for id in Set(entries.keys).union(delayed.keys) { stop(id) }
    }

    private func matchingEntry(for selection: SessionRouteSelection) -> Entry? {
        let id = selection.original.id
        guard let entry = entries[id] else { return nil }
        guard ContinuousClock.now < deadline(for: entry),
              SSHTunnelReuseKey(selection) == entry.key, entry.tunnel.isRunning,
              entry.warmed ? AppSettings.prewarmSSHTunnels : AppSettings.sshTunnelRetentionMinutes > 0,
              entry.revision == SSHTunnelReuseRevision.capture(for: selection.actual) else {
            stop(id)
            return nil
        }
        if entry.ready == nil, !entry.tunnel.hasOwnedControlSocket {
            stop(id)
            return nil
        }
        return entry
    }

    private func watch(_ entry: Entry) {
        let id = entry.key.profileID
        entry.tunnel.onExit { [weak self, weak entry] _ in
            Task { @MainActor in
                guard let self, let entry, self.entries[id] === entry else { return }
                self.stop(id)
            }
        }
    }

    private func deadline(for entry: Entry) -> ContinuousClock.Instant {
        let timeout: Duration = entry.warmed ? .seconds(30) : .seconds(AppSettings.sshTunnelRetentionMinutes * 60)
        return entry.insertedAt + timeout
    }

    private func scheduleExpiry(_ entry: Entry) {
        entry.expiry?.cancel()
        let deadline = deadline(for: entry)
        let id = entry.key.profileID
        entry.expiry = Task { [weak self, weak entry] in
            do { try await ContinuousClock().sleep(until: deadline) } catch { return }
            guard let self, let entry, self.entries[id] === entry else { return }
            self.stop(id)
        }
    }

    private func applySettings() {
        for (id, entry) in Array(entries) {
            if entry.warmed ? !AppSettings.prewarmSSHTunnels : AppSettings.sshTunnelRetentionMinutes == 0 {
                stop(id)
            } else {
                scheduleExpiry(entry)
            }
        }
        if !AppSettings.prewarmSSHTunnels {
            for id in Array(delayed.keys) { cancelDelay(for: id) }
        }
    }
}
