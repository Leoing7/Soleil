import Foundation
import IOKit.pwr_mgt
import SoleilCore
import Observation

extension AppSettingsKey {
    static let preventSleepDuringSessions = "preventSleepDuringSessions"
    static let preventSleepDuringTransfers = "preventSleepDuringTransfers"
    static let keepDisplayAwakeDuringSessions = "keepDisplayAwakeDuringSessions"
}

extension AppSettings {
    static let defaultPreventSleepDuringSessions = true
    static let defaultPreventSleepDuringTransfers = true
    static let defaultKeepDisplayAwakeDuringSessions = false

    fileprivate static func bool(_ key: String, _ fallback: Bool) -> Bool {
        UserDefaults.standard.object(forKey: key) as? Bool ?? fallback
    }
}

/// Idle-sleep assertions on this Mac while sessions run or files transfer (closing the lid
/// still sleeps), and the opt-in keep-awake loop on SSH servers.
@MainActor
final class SleepGuard {
    private enum Kind: CaseIterable {
        case session, transfer, display

        var name: String {
            switch self {
            case .session: return "Soleil：远程会话进行中"
            case .transfer: return "Soleil：文件传输中"
            case .display: return "Soleil：远程会话进行中（保持屏幕常亮）"
            }
        }

        var type: String {
            self == .display ? kIOPMAssertPreventUserIdleDisplaySleep : kIOPMAssertPreventUserIdleSystemSleep
        }
    }

    private let coordinator: SessionCoordinator
    private let fileBrowsers: FileBrowsers
    private let library: DeviceListViewModel
    private var assertions: [Kind: IOPMAssertionID] = [:]
    private var remoteTasks: [UUID: Task<Void, Never>] = [:]
    private var defaultsObserver: NSObjectProtocol?

    init(coordinator: SessionCoordinator, fileBrowsers: FileBrowsers, library: DeviceListViewModel) {
        self.coordinator = coordinator
        self.fileBrowsers = fileBrowsers
        self.library = library
    }

    func start() {
        observe()
        defaultsObserver = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification,
                                                                  object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.update() }
        }
    }

    func stop() {
        for task in remoteTasks.values { task.cancel() }
        remoteTasks.removeAll()
        for kind in Kind.allCases { set(kind, false) }
    }

    private func observe() {
        withObservationTracking {
            update()
        } onChange: { [weak self] in
            Task { @MainActor in self?.observe() }
        }
    }

    private func update() {
        let sessions = coordinator.activeProfiles
        let transfers = fileBrowsers.activeTransferCount
        set(.session, !sessions.isEmpty
            && AppSettings.bool(AppSettingsKey.preventSleepDuringSessions, AppSettings.defaultPreventSleepDuringSessions))
        set(.transfer, transfers > 0
            && AppSettings.bool(AppSettingsKey.preventSleepDuringTransfers, AppSettings.defaultPreventSleepDuringTransfers))
        set(.display, !sessions.isEmpty
            && AppSettings.bool(AppSettingsKey.keepDisplayAwakeDuringSessions, AppSettings.defaultKeepDisplayAwakeDuringSessions))

        let wanted = Set(sessions.filter {
            $0.remote.preventRemoteSleep && $0.remoteSystem != .windows && coordinator.status(of: $0.id)?.isEstablished == true
        }.map(\.id))
        for (id, task) in remoteTasks where !wanted.contains(id) {
            task.cancel()
            remoteTasks[id] = nil
        }
        for id in wanted where remoteTasks[id] == nil {
            remoteTasks[id] = Task { [weak self] in await self?.keepRemoteAwake(id) }
        }
    }

    private func set(_ kind: Kind, _ wanted: Bool) {
        if wanted, assertions[kind] == nil {
            var id = IOPMAssertionID(0)
            if IOPMAssertionCreateWithName(kind.type as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                           kind.name as CFString, &id) == kIOReturnSuccess {
                assertions[kind] = id
            }
        } else if !wanted, let id = assertions.removeValue(forKey: kind) {
            IOPMAssertionRelease(id)
        }
    }

    /// Every 5 minutes over the session's ControlMaster or key login (as N2's sampler); retries
    /// every 20 seconds until the first run succeeds. Never asks for a password.
    private func keepRemoteAwake(_ id: UUID) async {
        var succeeded = false
        while !Task.isCancelled {
            if let profile = library.profile(id: id),
               let arguments = RemoteCommandRunner.backgroundArguments(
                   for: profile.tunnel, controlPath: coordinator.sharedSSHControlPath(for: id),
                   command: RemoteKeepAwake.script.command),
               let output = try? await RemoteCommandRunner.run(arguments: arguments, timeout: .seconds(15)) {
                succeeded = output.text.contains("SOLEIL-AWAKE caffeinate") || output.text.contains("SOLEIL-AWAKE systemd")
                if output.text.contains("SOLEIL-AWAKE unsupported") { return }
            }
            try? await Task.sleep(for: succeeded ? RemoteKeepAwake.interval : .seconds(20))
        }
    }
}
