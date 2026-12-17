import AppKit
import Foundation
import SoleilCore

/// Opens an interactive SSH login to a connection's SSH server in the chosen terminal app.
@MainActor
enum SSHTerminalLauncher {
    static let appKey = "sshTerminalApp"
    static let customPathKey = "sshTerminalCustomPath"

    static var chosenApp: SSHTerminal.App {
        UserDefaults.standard.string(forKey: appKey).flatMap(SSHTerminal.App.init(rawValue:)) ?? .terminal
    }

    static func applicationURL(for app: SSHTerminal.App) -> URL? {
        if app == .custom {
            return UserDefaults.standard.string(forKey: customPathKey).map { URL(fileURLWithPath: $0) }
                .flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
        }
        return app.bundleIdentifier.flatMap { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }
    }

    /// - Parameter controlPath: the running session's ControlMaster socket, if its tunnel is up.
    static func open(_ profile: ConnectionProfile?, controlPath: String?) {
        guard let profile, profile.tunnel.isConfigured else {
            show("没有设置 SSH 服务器", "在“编辑连接”的 SSH 页填写服务器后才能在终端中打开。")
            return
        }
        let app = chosenApp
        guard let appURL = applicationURL(for: app) ?? applicationURL(for: .terminal) else {
            show("找不到终端应用", "请在 Soleil 设置里选择终端应用。")
            return
        }
        let arguments = SSHTerminal.arguments(for: profile.tunnel, reusing: controlPath)
        let title = "\(profile.name) — SSH"
        let script = SSHTerminal.script(arguments: arguments, title: title)
        let file: URL
        do {
            file = try SSHTerminal.writeCommandFile(script, name: profile.name)
        } catch {
            show("无法准备终端命令", error.localizedDescription)
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        let isGhostty = appURL == applicationURL(for: .ghostty) && app != .terminal
        let done: @Sendable (Any?, (any Error)?) -> Void = { _, error in
            guard let error else { return }
            Task { @MainActor in
                try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
                show("无法打开终端", error.localizedDescription)
            }
        }
        if isGhostty {
            // Ghostty runs a command given with -e rather than opening .command files.
            configuration.createsNewApplicationInstance = true
            configuration.arguments = ["-e", file.path]
            NSWorkspace.shared.openApplication(at: appURL, configuration: configuration) { done($0, $1) }
        } else {
            NSWorkspace.shared.open([file], withApplicationAt: appURL, configuration: configuration) { done($0, $1) }
        }
        // The script removes itself when it starts; clean up if the terminal never ran it.
        Task {
            try? await Task.sleep(for: .seconds(120))
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
    }

    private static func show(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.runModal()
    }
}
