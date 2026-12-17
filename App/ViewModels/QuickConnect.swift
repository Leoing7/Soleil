import Foundation
import SoleilCore
import Observation

/// ⌘K "快速连接" and the quick-connected devices that are not saved yet.
@Observable
@MainActor
final class QuickConnectModel {
    var isPresented = false

    @ObservationIgnored private let library: DeviceListViewModel
    @ObservationIgnored private let coordinator: SessionCoordinator
    @ObservationIgnored private let forget: (UUID) -> Void
    @ObservationIgnored private var discarding: Set<UUID> = []
    @ObservationIgnored private var discardWatch: Task<Void, Never>?

    /// - Parameter forget: drops file browser and host state of a removed device.
    init(library: DeviceListViewModel, coordinator: SessionCoordinator, forget: @escaping (UUID) -> Void) {
        self.library = library
        self.coordinator = coordinator
        self.forget = forget
    }

    /// Quick-connected devices waiting for "保存" or "不保存".
    var unsaved: [ConnectionProfile] {
        library.profiles.filter { library.temporaryIDs.contains($0.id) && !discarding.contains($0.id) }
    }

    var profiles: [ConnectionProfile] { library.profiles }

    var defaultUsername: String { QuickConnect.usualUsername(in: library.profiles, fallback: NSUserName()) }

    func connect(_ profileID: UUID) {
        isPresented = false
        // Let the sheet close first: connecting may ask for a password in a sheet of its own.
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            coordinator.connect(profileID)
        }
    }

    /// Saved remote programs of every device matching `query`; an offline device is one whose
    /// last check got no answer.
    func programs(_ query: String, reachability: (UUID) -> DeviceReachability?) -> [QuickConnect.ProgramMatch] {
        QuickConnect.programMatches(
            query, in: library.profiles.filter(SessionCoordinator.offersRemoteApps),
            isRunning: { [coordinator] id, app in coordinator.remoteAppWindows[id]?.activationWindow(for: app) != nil },
            isOffline: { reachability($0)?.latestResult?.isReachable == false })
    }

    /// Switches to the program's open window, or opens it (connecting first when needed).
    func open(_ program: QuickConnect.ProgramMatch) {
        isPresented = false
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            guard let app = library.profiles.first(where: { $0.id == program.profileID })?
                .remoteApps.first(where: { $0.id == program.app.id }) else { return }
            coordinator.openOrActivateRemoteApp(app, on: program.profileID)
        }
    }

    /// A saved device at that address connects as it is; a new one connects once with defaults.
    func connect(_ address: QuickConnect.Address) {
        if let saved = QuickConnect.saved(address, in: library.profiles) {
            connect(saved.id)
            return
        }
        var profile = QuickConnect.profile(for: address, defaultUsername: defaultUsername)
        NewDeviceDefaults.apply(to: &profile)
        library.addTemporary(profile)
        connect(profile.id)
    }

    func save(_ profileID: UUID) {
        library.keep(id: profileID)
    }

    func saveAndEdit(_ profileID: UUID) {
        library.keep(id: profileID)
        coordinator.edit(profileID)
    }

    /// Removes the device now, or when its session ends.
    func discard(_ profileID: UUID) {
        guard coordinator.status(of: profileID) != nil else {
            remove(profileID)
            return
        }
        discarding.insert(profileID)
        guard discardWatch == nil else { return }
        discardWatch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                guard let self else { return }
                for id in self.discarding where self.coordinator.status(of: id) == nil { self.remove(id) }
                if self.discarding.isEmpty { break }
            }
            self?.discardWatch = nil
        }
    }

    private func remove(_ profileID: UUID) {
        discarding.remove(profileID)
        guard library.temporaryIDs.contains(profileID) else { return }
        forget(profileID)
        coordinator.deleteProfile(profileID)
    }
}
