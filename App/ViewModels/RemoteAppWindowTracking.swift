import SoleilCore
import OSLog

extension SessionCoordinator {
    func receiveRemoteAppWindow(_ window: RemoteAppWindow, profileID: UUID) {
        guard remoteApp(of: profileID) != nil else { return }
        var windows = remoteAppWindows[profileID] ?? RemoteAppWindows()
        windows.update(window)
        remoteAppWindows[profileID] = windows
        learnHandedOffWindow(on: profileID)
        remoteAppDock?.changed(profileID)
        if let notice = remoteAppNotices[profileID], hasRemoteAppWindow(notice, on: profileID) ||
            hasNewWindow(since: notice, on: profileID) {
            remoteAppNotices[profileID] = nil
        }
    }

    func checkRemoteAppWindow(_ program: RemoteApp, profileID: UUID) {
        remoteAppLaunchChecks[profileID]?[program.id]?.cancel()
        remoteAppNotices[profileID] = nil
        guard !hasRemoteAppWindow(program, on: profileID) else { return }
        remoteAppLaunchBaselines[profileID, default: [:]][program.id] =
            remoteAppWindows[profileID]?.visibleRootIDs ?? []
        remoteAppLaunchChecks[profileID, default: [:]][program.id] = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
            guard let self else { return }
            self.remoteAppLaunchChecks[profileID]?[program.id] = nil
            guard self.remoteAppControl(for: profileID) != nil,
                  !self.hasRemoteAppWindow(program, on: profileID),
                  !self.hasNewWindow(since: program, on: profileID) else { return }
            self.remoteAppNotices[profileID] = program
        }
    }

    func clearRemoteAppWindows(_ profileID: UUID) {
        remoteAppDock?.stop(profileID)
        if let coverage = remoteAppWindows.removeValue(forKey: profileID)?.coverage, coverage.total > 0 {
            Logger(subsystem: "io.github.leoing7.soleil", category: "RemoteApp")
                .info("RAIL windows: \(coverage.total), with AppID: \(coverage.appID), with process image: \(coverage.image)")
        }
        remoteAppLaunchChecks.removeValue(forKey: profileID)?.values.forEach { $0.cancel() }
        remoteAppLaunchBaselines[profileID] = nil
        remoteAppNotices[profileID] = nil
    }

    func openDesktopFromRemoteAppNotice(_ profileID: UUID) {
        remoteAppNotices[profileID] = nil
        disconnect(profileID)
        Task { [weak self] in
            let deadline = ContinuousClock.now + .seconds(15)
            while let self, self.hasActivity(for: profileID), ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(200))
            }
            guard let self, !self.hasActivity(for: profileID) else { return }
            self.connect(profileID)
        }
    }

    /// A launcher such as WPS's ksolaunch.exe hands off to another process, so its window never
    /// matches the program; any top-level window that appeared after the request counts then.
    private func hasNewWindow(since program: RemoteApp, on profileID: UUID) -> Bool {
        guard let baseline = remoteAppLaunchBaselines[profileID]?[program.id],
              let current = remoteAppWindows[profileID]?.visibleRootIDs else { return false }
        return !current.subtracting(baseline).isEmpty
    }

    /// While one launch is waiting for its window, a window that appeared under
    /// another process's App ID (WPS) teaches the program that App ID, saved with the device.
    /// Its Dock icon then carries the program's name, and a second launch finds it running.
    private func learnHandedOffWindow(on profileID: UUID) {
        var pending = Set(remoteAppLaunchChecks[profileID].map { Array($0.keys) } ?? [])
        if let notice = remoteAppNotices[profileID] { pending.insert(notice.id) }
        guard pending.count == 1, let programID = pending.first,
              let baseline = remoteAppLaunchBaselines[profileID]?[programID],
              let windows = remoteAppWindows[profileID] else { return }
        let learned = updateRemoteApps(of: profileID) { apps in
            guard let index = apps.firstIndex(where: { $0.id == programID }),
                  let appID = windows.handedOffAppID(for: apps[index], programs: apps, since: baseline)
            else { return false }
            return apps[index].rememberWindowAppID(appID)
        }
        guard learned else { return }
        remoteAppLaunchChecks[profileID]?.removeValue(forKey: programID)?.cancel()
        if remoteAppNotices[profileID]?.id == programID { remoteAppNotices[profileID] = nil }
        Logger(subsystem: "io.github.leoing7.soleil", category: "RemoteApp")
            .info("RemoteApp learned the App ID of a handed-off window")
    }

    private func hasRemoteAppWindow(_ program: RemoteApp, on profileID: UUID) -> Bool {
        remoteAppWindows[profileID]?.activationWindow(for: program) != nil
    }

    func runningRemoteAppIDs(_ programs: [RemoteApp], on profileID: UUID) -> Set<UUID> {
        Set(programs.lazy.filter { self.hasRemoteAppWindow($0, on: profileID) }.map(\.id))
    }
}
