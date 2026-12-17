import CoreFoundation
import Foundation
import IOKit.ps
import SoleilCore
import Observation

@MainActor
@Observable
final class PowerQualityMonitor {
    private(set) var policy = AppSettings.powerQualityPolicy
    private(set) var state = SessionPowerState()
    @ObservationIgnored private var tasks: [Task<Void, Never>] = []
    @ObservationIgnored private var powerSource: CFRunLoopSource?

    init() {
        refresh()
        let center = NotificationCenter.default
        tasks = [Notification.Name.NSProcessInfoPowerStateDidChange, UserDefaults.didChangeNotification].map { name in
            Task { [weak self] in
                for await _ in center.notifications(named: name) {
                    guard let self else { return }
                    self.refresh()
                }
            }
        }
        let context = Unmanaged.passUnretained(self).toOpaque()
        powerSource = IOPSNotificationCreateRunLoopSource({ context in
            guard let context else { return }
            let monitor = Unmanaged<PowerQualityMonitor>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated { monitor.refresh() }
        }, context)?.takeRetainedValue()
        if let powerSource {
            CFRunLoopAddSource(CFRunLoopGetMain(), powerSource, .commonModes)
        }
    }

    isolated deinit {
        tasks.forEach { $0.cancel() }
        if let powerSource { CFRunLoopSourceInvalidate(powerSource) }
    }

    var isActive: Bool { policy.usesPowerQuality(for: state) }

    static var currentActivation: Bool {
        let policy = AppSettings.powerQualityPolicy
        return policy.enabled && policy.usesPowerQuality(for: readState())
    }

    func refresh() {
        let nextPolicy = AppSettings.powerQualityPolicy
        if policy != nextPolicy { policy = nextPolicy }
        guard policy.enabled else { return }
        let nextState = Self.readState()
        if state != nextState { state = nextState }
    }

    private static func readState() -> SessionPowerState {
        var state = SessionPowerState(lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled)
        guard let information = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let sources = IOPSCopyPowerSourcesList(information)?.takeRetainedValue() as? [AnyObject] else {
            return state
        }
        for source in sources {
            guard let battery = IOPSGetPowerSourceDescription(information, source)?.takeUnretainedValue()
                    as? [String: Any],
                  battery[kIOPSTypeKey] as? String == kIOPSInternalBatteryType else { continue }
            state.onBattery = battery[kIOPSPowerSourceStateKey] as? String == kIOPSBatteryPowerValue
            if let current = battery[kIOPSCurrentCapacityKey] as? Double, current >= 0,
               let maximum = battery[kIOPSMaxCapacityKey] as? Double, maximum > 0 {
                state.batteryFraction = min(1, current / maximum)
            }
            break
        }
        return state
    }
}
