import Foundation
import SoleilCore

/// Windows RemoteApp permissions and Start menu programs.
/// Both only when the RDP server is the SSH server and it runs Windows.
extension RemoteHostModel {
    var remoteAppsApply: Bool {
        guard BetaFeatures.remotePrograms, let profile, RDPServiceRescue.applies(to: profile) else { return false }
        return system == .windows
    }

    func loadAllowListBackup() {
        guard let profile, let backup = environment.allowListStore.load(RemoteAppAllowList.Backup.self, for: profileID),
              backup.server == profile.tunnel.summary else {
            allowListBackup = nil
            return
        }
        allowListBackup = backup
    }

    func readAllowList(quiet: Bool = false) async throws(RemoteHostError) {
        if !quiet { activity = .running("正在读取远程程序设置…") }
        guard try await remoteSystem() == .windows else {
            allowList = nil
            return
        }
        let output = try await run(RemoteAppAllowList.readScript, timeout: .seconds(30))
        guard let reading = RemoteAppAllowList.parseReading(output.text) else {
            allowList = nil
            if !quiet { notice = Notice(title: "读取远程程序设置失败", detail: "", isError: true) }
            return
        }
        allowList = reading
    }

    func setRemoteAppAllowList(_ allowed: Bool) async throws(RemoteHostError) {
        guard let profile else { throw .notConfigured }
        try await readAllowList(quiet: true)
        guard let reading = allowList else {
            notice = Notice(title: "读取远程程序设置失败", detail: "", isError: true)
            return
        }
        guard reading.isAdministrator else {
            notice = Notice(title: "需要管理员账户", detail: "", isError: true)
            return
        }
        guard reading.canChange else {
            notice = Notice(title: "无法修改当前远程程序设置", detail: "", isError: true)
            return
        }
        guard reading.allowsAnyProgram != allowed,
              let script = RemoteAppAllowList.writeScript(allowed ? 1 : 0) else { return }
        activity = .running("正在修改远程程序设置…")
        let previous = allowListBackup
        let backup = previous ?? RemoteAppAllowList.Backup(of: reading, server: profile.tunnel.summary)
        do {
            try environment.allowListStore.save(backup, for: profileID)
        } catch {
            notice = Notice(title: "无法保存远程程序设置备份", detail: "", isError: true)
            return
        }
        allowListBackup = backup
        switch RemoteAppAllowList.writeOutcome(try await run(script, timeout: .seconds(30))) {
        case .written:
            notice = Notice(title: allowed ? "已允许打开任意程序" : "已限制为仅打开已发布的程序",
                            detail: "下次连接后生效。")
        case .needsAdministrator:
            if previous == nil {
                environment.allowListStore.remove(for: profileID)
                allowListBackup = nil
            }
            notice = Notice(title: "需要管理员账户", detail: "", isError: true)
        case .failed:
            notice = Notice(title: "修改远程程序设置失败", detail: "", isError: true)
        }
        try? await readAllowList(quiet: true)
    }

    func restoreAllowList() async throws(RemoteHostError) {
        guard let backup = allowListBackup else { return }
        guard let value = backup.restoreValue,
              let script = RemoteAppAllowList.writeScript(value, removeEmptyKey: value == nil && backup.createdKey) else {
            notice = Notice(title: "无法自动恢复修改前的远程程序设置", detail: "", isError: true)
            return
        }
        activity = .running("正在恢复远程程序设置…")
        switch RemoteAppAllowList.writeOutcome(try await run(script, timeout: .seconds(30))) {
        case .written:
            environment.allowListStore.remove(for: profileID)
            allowListBackup = nil
            notice = Notice(title: "已恢复修改前的设置", detail: "下次连接后生效。")
        case .needsAdministrator:
            notice = Notice(title: "需要管理员账户", detail: "", isError: true)
        case .failed:
            notice = Notice(title: "恢复远程程序设置失败", detail: "", isError: true)
        }
        try? await readAllowList(quiet: true)
    }

    func listStartApps() async throws(RemoteHostError) {
        activity = .running("正在读取开始菜单里的程序…")
        guard try await remoteSystem() == .windows else {
            notice = Notice(title: "不是 Windows", detail: "只有 Windows 能打开远程程序。", isError: true)
            return
        }
        let output = try await run(RemoteAppCatalog.startAppsScript, timeout: .seconds(40))
        guard let listing = RemoteAppCatalog.parse(output.text) else {
            notice = Notice(title: "没有读到开始菜单", detail: output.stderr.last ?? "退出码 \(output.status)", isError: true)
            return
        }
        startApps = listing
    }

    /// Adds a Start menu program to the device's RemoteApp list (once per program).
    @discardableResult
    func addRemoteApp(_ app: StartApp) -> Bool {
        guard var profile, let listing = startApps,
              RemoteAppCatalog.problem(for: app, windowsFolder: listing.windowsFolder) == nil else { return false }
        guard !RemoteAppCatalog.isSaved(app, in: profile.remoteApps, windowsFolder: listing.windowsFolder) else {
            return false
        }
        let remote = RemoteAppCatalog.remoteApp(for: app, windowsFolder: listing.windowsFolder)
        profile.remoteApps.append(remote)
        environment.updateProfile(profile)
        return true
    }

    func hasRemoteApp(_ app: StartApp) -> Bool {
        guard let profile, let listing = startApps else { return false }
        return RemoteAppCatalog.isSaved(app, in: profile.remoteApps, windowsFolder: listing.windowsFolder)
    }
}
