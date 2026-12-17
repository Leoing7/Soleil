import AppKit
import SoleilCore

/// "扫描 Mac 上的程序": the Applications folders read over SSH (`MacAppCatalog.listScript`),
/// with icons. Nothing on the Mac changes and no session is needed. One model per device;
/// `MacAppScanWindow` shows it.
@Observable
@MainActor
final class MacAppScans {
    @ObservationIgnored var openWindow: ((UUID) -> Void)?
    @ObservationIgnored private var models: [UUID: MacAppScanModel] = [:]
    private let library: DeviceListViewModel
    private let coordinator: SessionCoordinator
    private let hosts: RemoteHosts

    init(library: DeviceListViewModel, coordinator: SessionCoordinator, hosts: RemoteHosts) {
        self.library = library
        self.coordinator = coordinator
        self.hosts = hosts
    }

    func model(for profileID: UUID) -> MacAppScanModel {
        if let model = models[profileID] { return model }
        let model = MacAppScanModel(profileID: profileID, library: library, coordinator: coordinator, hosts: hosts)
        models[profileID] = model
        return model
    }

    /// Opens the window; the first time it scans at once (reading only).
    func show(_ profileID: UUID) {
        openWindow?(profileID)
        let model = model(for: profileID)
        if !model.isRunning, model.listing == nil { model.start() }
    }

    func forget(_ profileID: UUID) {
        models.removeValue(forKey: profileID)?.cancel()
    }
}

@Observable
@MainActor
final class MacAppScanModel {
    enum Phase: Equatable {
        case idle, scanning, finished
        /// `login`: the SSH login needs the host window.
        case failed(title: String, detail: String, login: Bool)
    }

    let profileID: UUID
    private(set) var phase: Phase = .idle
    private(set) var listing: [MacApp]?
    var filter = ""
    @ObservationIgnored private var task: Task<Void, Never>?
    private let library: DeviceListViewModel
    private unowned let coordinator: SessionCoordinator
    private let hosts: RemoteHosts

    init(profileID: UUID, library: DeviceListViewModel, coordinator: SessionCoordinator, hosts: RemoteHosts) {
        self.profileID = profileID
        self.library = library
        self.coordinator = coordinator
        self.hosts = hosts
    }

    var profile: ConnectionProfile? { library.profile(id: profileID) }
    var isRunning: Bool { phase == .scanning }
    /// The device's editor is open; changing the list now would be lost when it saves.
    var isBeingEdited: Bool {
        if case let .editor(profile, _) = coordinator.activeSheet { return profile.id == profileID }
        return false
    }

    var apps: [MacApp] {
        let all = listing ?? []
        let text = filter.trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? all : all.filter {
            $0.name.localizedCaseInsensitiveContains(text) || $0.bundleID.localizedCaseInsensitiveContains(text)
        }
    }

    func start() {
        guard task == nil else { return }
        phase = .scanning
        task = Task { [weak self] in
            await self?.run()
            self?.task = nil
        }
    }

    func cancel() {
        task?.cancel()
    }

    func openHostWindow() {
        hosts.show(profileID)
    }

    // MARK: Adding

    func isAdded(_ app: MacApp) -> Bool {
        profile?.macApps.contains { Self.same($0, app) } ?? false
    }

    func add(_ app: MacApp) {
        guard !isBeingEdited, var profile, !profile.macApps.contains(where: { Self.same($0, app) }) else { return }
        profile.macApps.append(app)
        library.update(profile)
    }

    func remove(_ app: MacApp) {
        guard !isBeingEdited, var profile else { return }
        profile.macApps.removeAll { Self.same($0, app) }
        library.update(profile)
    }

    static func same(_ a: MacApp, _ b: MacApp) -> Bool {
        a.bundleID.caseInsensitiveCompare(b.bundleID) == .orderedSame
    }

    // MARK: Scanning

    private func run() async {
        let host = hosts.model(for: profileID)
        do throws(RemoteHostError) {
            let system = try await host.remoteSystem()
            guard system == .macOS else {
                fail("这台电脑不是 Mac", "SSH 服务器报告的系统是 \(system.title)。Windows 程序请用“打开远程程序”。")
                return
            }
            let socket = try await host.controlSocket()
            let output: RemoteCommandOutput
            do {
                output = try await RemoteCommandRunner.run(MacAppCatalog.listScript, overControlSocket: socket.path,
                                                           host: socket.host, timeout: .seconds(90),
                                                           outputLimit: MacAppCatalog.outputLimit)
            } catch {
                throw .command(error)
            }
            if Task.isCancelled {
                phase = .idle
                return
            }
            guard output.status == 0, let found = MacAppCatalog.parse(String(decoding: output.stdout, as: UTF8.self)) else {
                fail("没有读到程序列表", output.stderr.last ?? "osascript 退出码 \(output.status)。")
                return
            }
            listing = found
            phase = .finished
        } catch {
            switch error {
            case .cancelled:
                phase = .idle
            case .needsPassword:
                phase = .failed(title: "SSH 需要密码", detail: "在“主机”窗口登录这台 Mac 之后再扫描。", login: true)
            default:
                fail("扫描没有完成", MacAppSessions.describe(error))
            }
        }
    }

    private func fail(_ title: String, _ detail: String) {
        phase = .failed(title: title, detail: detail, login: false)
    }
}
