import AppKit
import SoleilCore

/// Windows programs as their own Mac windows (RemoteApp). The first program opens a
/// RemoteApp connection; later ones go to that session as `rail-exec`, so a second connection
/// never takes the first one over.
extension SessionCoordinator {
    /// Where "打开远程程序" shows: every device not known to run macOS or Linux. A device without
    /// an SSH server is never detected, so an unknown system offers it too (with only
    /// "添加远程程序…" until programs are saved); otherwise the feature could not be found.
    static func offersRemoteApps(_ profile: ConnectionProfile) -> Bool {
        guard BetaFeatures.remotePrograms else { return false }
        switch profile.remoteSystem {
        case .windows: return true
        // A Mac icon of unknown system gets "打开 Mac 程序" instead.
        case nil: return !MacAppSessions.isMacIcon(profile.iconID)
        default: return false
        }
    }

    func manageRemoteApps(_ profileID: UUID) {
        edit(profileID)
        editorShowsRemoteApps = true
    }

    func openOrActivateRemoteApp(_ app: RemoteApp, on profileID: UUID) {
        guard let window = remoteAppWindows[profileID]?.activationWindow(for: app) else {
            openRemoteApp(app, on: profileID)
            return
        }
        guard let control = remoteAppControl(for: profileID) else {
            bringToFront(profileID)
            return
        }
        Task {
            if let pid = engineProcessID(for: profileID), let sessionApp = NSRunningApplication(processIdentifier: pid) {
                NSApp.yieldActivation(to: sessionApp)
            }
            let command = EngineControlCommand.railActivateWindow(
                window: window.id, proxyPID: ProcessInfo.processInfo.processIdentifier,
                deadlineNS: DockIPC.now + 600_000_000)
            do {
                try await control.send(command, timeout: .milliseconds(600))
            } catch {
                if remoteAppWindows[profileID]?.activationWindow(for: app) == nil {
                    openRemoteApp(app, on: profileID)
                } else {
                    bringToFront(profileID)
                }
            }
        }
    }

    func removeRemoteApp(_ app: RemoteApp, from profileID: UUID) {
        _ = updateRemoteApps(of: profileID) { programs in
            guard let index = programs.firstIndex(where: { $0.id == app.id }) else { return false }
            programs.remove(at: index)
            return true
        }
    }

    func openRemoteApp(_ app: RemoteApp, on profileID: UUID) {
        let command: EngineControlCommand
        do throws(RemoteAppError) {
            command = try app.executeCommand()
        } catch {
            Self.showRemoteAppAlert("无法打开“\(app.displayName)”", error.message)
            return
        }
        if let control = remoteAppControl(for: profileID) {
            Task { [weak self] in
                do {
                    try await control.send(command, timeout: .seconds(10))
                    self?.checkRemoteAppWindow(app, profileID: profileID)
                    if !RemoteAppDock.enabled || NSApp.isActive { self?.bringToFront(profileID) }
                } catch let error as EngineControlError where error == .rejected {
                    Self.showRemoteAppAlert("无法打开“\(app.displayName)”",
                                            "第一个远程程序还没有打开，或 Windows 没有接受请求。稍后再试。")
                } catch {
                    Self.showRemoteAppAlert("无法打开“\(app.displayName)”", error.localizedDescription)
                }
            }
            return
        }
        guard hasActivity(for: profileID) else {
            connect(profileID, remoteApp: app)
            return
        }
        if remoteApp(of: profileID) != nil || remoteAppLaunches[profileID] != nil {
            Self.showRemoteAppAlert("远程程序还在连接",
                                    "连上并打开第一个程序后，再打开“\(app.displayName)”。")
            return
        }
        // A desktop session of this device: RemoteApp needs its own connection.
        let alert = NSAlert()
        alert.messageText = "断开远程桌面并打开“\(app.displayName)”？"
        alert.informativeText = "这台设备正在以整个桌面连接。远程程序需要重新连接：桌面会话会断开，"
            + "打开的程序在 Windows 上继续运行。"
        alert.addButton(withTitle: "断开并打开")
        alert.addButton(withTitle: "取消")
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        disconnect(profileID)
        Task { [weak self] in
            let deadline = ContinuousClock.now + .seconds(15)
            while let self, self.hasActivity(for: profileID), ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(200))
            }
            guard let self, !self.hasActivity(for: profileID) else { return }
            self.connect(profileID, remoteApp: app)
        }
    }

    /// The engine's `rail-exec-failed`: the first program ends the session (shown when it
    /// ends); a later one only fails itself.
    func remoteAppFailed(_ result: Int, first: Bool, for profileID: UUID) {
        if first {
            clearRemoteAppWindows(profileID)
            remoteAppLaunchFailures[profileID] = result
            return
        }
        Self.showRemoteAppAlert("Windows 没有打开这个程序", RemoteAppExecResult.detail(result))
    }

    static func showRemoteAppAlert(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "好")
        NSApp.activate()
        alert.runModal()
    }
}
