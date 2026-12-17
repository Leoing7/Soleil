import Foundation
import Network

/// Reuses the current system path while the app waits to reconnect.
final class NetworkAvailability {
    private let monitor = NWPathMonitor()

    init() {
        monitor.start(queue: DispatchQueue(label: "io.github.leoing7.soleil.network-availability"))
    }

    deinit { monitor.cancel() }

    @MainActor
    func wait(until deadline: ContinuousClock.Instant) async -> Bool {
        while !Task.isCancelled {
            let remaining = ContinuousClock.now.duration(to: deadline)
            guard remaining > .zero else { return false }
            if monitor.currentPath.status == .satisfied { return true }
            do { try await Task.sleep(for: min(.seconds(1), remaining)) } catch { return false }
        }
        return false
    }
}
