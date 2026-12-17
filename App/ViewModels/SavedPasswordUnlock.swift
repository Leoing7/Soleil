import AppKit
import Foundation
import SoleilCore
import LocalAuthentication

/// Touch ID, or the Mac's login password, through `LAContext`.
struct DeviceOwnerGate: UserPresenceGate {
    func verify(reason: String) async -> Bool {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return false }
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        } catch {
            return false
        }
    }
}

/// The app-wide unlock state and its settings.
enum SavedPasswordUnlock {
    static let enabledKey = "verifyBeforeSavedPasswords"
    static let graceKey = "savedPasswordGraceMinutes"
    static let defaultGrace = PasswordUnlockGrace.fiveMinutes

    static var settings: PasswordUnlock.Settings {
        let preferences = UserDefaults.standard
        let grace = (preferences.object(forKey: graceKey) as? Int).flatMap(PasswordUnlockGrace.init(rawValue:))
        return PasswordUnlock.Settings(isEnabled: preferences.bool(forKey: enabledKey), grace: grace ?? defaultGrace)
    }

    /// The one instance, locked again when the screen locks or the Mac sleeps.
    @MainActor static let shared: PasswordUnlock = {
        let unlock = PasswordUnlock(gate: DeviceOwnerGate(), settings: { settings })
        unlock.onLock = { StartupSavedPasswords.shared.clear() }
        let workspace = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification,
                     NSWorkspace.sessionDidResignActiveNotification] {
            workspace.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { unlock.lock() }
            }
        }
        DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { unlock.lock() }
        }
        return unlock
    }()

    /// For file and host windows: whether a saved password may be read now. `unattended`
    /// work (automatic reconnects) never asks.
    @MainActor
    static func allowsRead(_ profileID: UUID, device: String, unattended: Bool) async -> Bool {
        let unlock = shared
        if unlock.mayRead(for: profileID) { return true }
        guard !unattended else { return false }
        unlock.beginAttempt(profileID)
        return await unlock.verify(for: profileID, device: device)
    }
}
