import Foundation
import SoleilCore

/// Actions on several selected devices.
@MainActor
enum DeviceBatch {
    /// One device at a time: the coordinator has a single sheet, so a second password prompt
    /// would replace the first. The next device starts once no sheet is up and the previous one
    /// is past route selection and wake (where its prompts come from).
    static func connect(_ ids: [UUID], coordinator: SessionCoordinator) {
        let idle = ids.filter { coordinator.status(of: $0) == nil }
        guard idle.count > 1 else {
            idle.first.map { coordinator.connect($0) }
            return
        }
        Task {
            for id in idle {
                await waitUntilQuiet(coordinator, after: nil)
                guard coordinator.status(of: id) == nil else { continue }
                coordinator.connect(id)
                try? await Task.sleep(for: .seconds(1))
                await waitUntilQuiet(coordinator, after: id)
            }
        }
    }

    /// Spaced out so each wake poll request reaches the reachability monitor.
    static func wake(_ ids: [UUID], coordinator: SessionCoordinator) {
        Task {
            for id in ids where coordinator.canWake(id) {
                coordinator.wake(id)
                try? await Task.sleep(for: .milliseconds(300))
            }
        }
    }

    private static func waitUntilQuiet(_ coordinator: SessionCoordinator, after id: UUID?) async {
        let deadline = ContinuousClock.now + .seconds(300)
        while ContinuousClock.now < deadline {
            let preparing: Bool
            switch id.flatMap({ coordinator.status(of: $0) }) {
            case .selectingRoute, .checkingBeforeWake, .waking: preparing = true
            default: preparing = false
            }
            if coordinator.activeSheet == nil && !preparing { return }
            try? await Task.sleep(for: .milliseconds(300))
        }
    }
}
