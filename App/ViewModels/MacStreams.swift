import AppKit
import SoleilCore

/// The agent inside this app (`Contents/Helpers/SoleilAgent.app`), copied to the Mac.
enum BundledMacAgent {
    static var url: URL? {
        let url = Bundle.main.bundleURL.appending(path: "Contents/Helpers/\(MacAgent.bundleName)")
        return FileManager.default.fileExists(atPath: url.appending(path: "Contents/MacOS/SoleilAgent").path)
            ? url : nil
    }

    static var version: String? {
        guard let url,
              let data = try? Data(contentsOf: url.appending(path: "Contents/Info.plist")),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any]
        else { return nil }
        return plist["CFBundleVersion"] as? String
    }

    /// The agent as a tar archive (no AppleDouble files), for `MacAgent.installScript`.
    nonisolated static func archive(_ url: URL) async -> Data? {
        await Task.detached {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
            process.arguments = ["--no-mac-metadata", "-cf", "-", "-C", url.deletingLastPathComponent().path,
                                 url.lastPathComponent]
            var environment = ProcessInfo.processInfo.environment
            environment["COPYFILE_DISABLE"] = "1"
            process.environment = environment
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = FileHandle.nullDevice
            do { try process.run() } catch { return nil }
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            return process.terminationStatus == 0 && !data.isEmpty ? data : nil
        }.value
    }
}

/// Mac programs as windows of their own (`MacProgramStream`). The agent is installed on the
/// Mac (or updated) over SSH before the first stream of a device, then each program is one
/// `MacAgent.streamScript` on this model's own SSH login, so it outlives a desktop session.
@MainActor
final class MacStreams {
    private var windows: [String: MacProgramStream] = [:]
    /// Devices whose agent matched this app's in this run.
    private var current: Set<UUID> = []
    let library: DeviceListViewModel
    let hosts: RemoteHosts

    init(library: DeviceListViewModel, hosts: RemoteHosts) {
        self.library = library
        self.hosts = hosts
    }

    private static func key(_ profileID: UUID, _ bundleID: String) -> String {
        profileID.uuidString + "/" + bundleID.lowercased()
    }

    func open(_ app: MacApp, on profileID: UUID) {
        let key = Self.key(profileID, app.bundleID)
        if let controller = windows[key] {
            controller.focus()
            return
        }
        let device = library.profile(id: profileID)?.name ?? ""
        let controller = MacProgramStream(app: app, device: device)
        controller.onClose = { [weak self] in self?.windows[key] = nil }
        controller.model.retry = { [weak self, weak controller] in
            guard let self, let controller else { return }
            self.start(controller, app: app, on: profileID)
        }
        controller.model.requestPermission = { [weak self, weak controller] in
            guard let self, let controller else { return }
            self.authorize(controller, on: profileID)
        }
        windows[key] = controller
        NSApp.activate()
        controller.showStatus()
        start(controller, app: app, on: profileID)
    }

    func forget(_ profileID: UUID) {
        current.remove(profileID)
        for (key, controller) in windows where key.hasPrefix(profileID.uuidString) { controller.close() }
    }

    func stopAll() {
        for controller in windows.values { controller.stop() }
    }

    private func start(_ controller: MacProgramStream, app: MacApp, on profileID: UUID) {
        controller.stop()
        controller.task = Task { [weak self, weak controller] in
            guard let self, let controller else { return }
            await self.run(controller, app: app, on: profileID)
        }
    }

    private func run(_ controller: MacProgramStream, app: MacApp, on profileID: UUID) async {
        let host = hosts.model(for: profileID)
        let model = controller.model
        model.phase = .preparing("正在检查 Mac 上的小助手")
        do {
            if let failure = try await installIfNeeded(host, on: profileID, model: model) {
                model.phase = .failed(failure)
                return
            }
            let output = try await host.run(MacAgent.statusScript, timeout: .seconds(30))
            guard !Task.isCancelled else { return }
            guard let status = MacAgent.Status.parse(output.stdout) else {
                current.remove(profileID)
                model.phase = .failed(output.status == MacAgent.launchFailedStatus
                    ? "Mac 没能启动小助手。" : "小助手没有回答（退出码 \(output.status)）。")
                return
            }
            model.status = status
            guard status.screen, status.trusted || model.viewOnly else {
                model.phase = .permission
                return
            }
            model.phase = .preparing("正在打开“\(app.displayName)”")
            if let open = MacAppCatalog.openScript(app.bundleID) {
                let opened = try await host.run(open, timeout: .seconds(20))
                guard opened.status == 0 else {
                    model.phase = .failed("Mac 没有打开这个程序，它可能被删掉或移动了。"
                        + (opened.stderr.last.map { "open 说：\($0)" } ?? ""))
                    return
                }
            }
            guard !Task.isCancelled, let script = MacAgent.streamScript(bundleID: app.bundleID) else { return }
            let socket = try await host.controlSocket(preferOwn: true)
            guard !Task.isCancelled else { return }
            model.phase = .preparing("正在等待画面")
            let stream: RemoteByteStream
            do {
                stream = try RemoteByteStream(script, overControlSocket: socket.path, host: socket.host)
            } catch {
                model.phase = .failed(error.localizedDescription)
                return
            }
            let end = await controller.play(stream)
            guard !Task.isCancelled else { return }
            switch end {
            case .exited(MacAgent.missingStatus):
                current.remove(profileID)
                model.phase = .failed("Mac 上找不到小助手了。")
            case .exited(MacAgent.launchFailedStatus):
                model.phase = .failed("Mac 没能启动小助手。")
            case .connectionFailed(let stderr):
                model.phase = .failed(stderr.last ?? "SSH 连接断开了。")
            case .exited, .lineTooLong:
                if controller.isClosed {
                } else if case .failed = model.phase {
                } else {
                    model.phase = .failed("和 Mac 上小助手的连接结束了。")
                }
            case .stopped:
                break
            }
        } catch {
            guard error != .cancelled else { return }
            model.phase = .failed(MacAppSessions.describe(error))
        }
    }

    /// Copies this app's agent to the Mac when the Mac has none or another version. Returns why
    /// it could not, or nil.
    private func installIfNeeded(_ host: RemoteHostModel, on profileID: UUID,
                                 model: MacStreamModel) async throws(RemoteHostError) -> String? {
        guard !current.contains(profileID) else { return nil }
        guard let url = BundledMacAgent.url, let version = BundledMacAgent.version else {
            return "这个 Soleil 没有带小助手。"
        }
        let installed = try await host.run(MacAgent.versionScript, timeout: .seconds(20))
        if installed.text.trimmingCharacters(in: .whitespacesAndNewlines) != version {
            model.phase = .preparing("正在把小助手装到 Mac 上")
            guard let archive = await BundledMacAgent.archive(url) else { return "没能打包小助手。" }
            let output = try await host.run(MacAgent.installScript, input: archive, timeout: .seconds(120))
            guard output.status == 0 else {
                return "没能把小助手装到 Mac 上。" + (output.stderr.last ?? "")
            }
            // A new copy is a new program to macOS: its permissions are asked for again.
            model.status = nil
        }
        current.insert(profileID)
        return nil
    }

    /// Shows the system's Screen Recording and Accessibility requests on the Mac's own screen.
    private func authorize(_ controller: MacProgramStream, on profileID: UUID) {
        let model = controller.model
        model.requesting = true
        Task { [weak self] in
            guard let self else { return }
            let host = self.hosts.model(for: profileID)
            do {
                let output = try await host.run(MacAgent.authorizeScript, timeout: .seconds(90))
                if let status = MacAgent.Status.parse(output.stdout) { model.status = status }
            } catch let error as RemoteHostError {
                model.phase = .failed(MacAppSessions.describe(error))
            } catch {}
            model.requesting = false
        }
    }
}
