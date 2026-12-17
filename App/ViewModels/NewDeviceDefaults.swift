import Foundation
import SoleilCore

/// What 设置 › 连接 gives a device when it is created (新建连接, nearby devices, SSH import,
/// quick connect). Existing devices keep their own settings.
enum NewDeviceDefaults {
    static let qualityPresetKey = "newDeviceQualityPreset"
    static let autoReconnectKey = "newDeviceAutoReconnect"
    static let wakeWhenMACKey = "newDeviceWakeWhenMAC"
    static let keyboardModeKey = "newDeviceKeyboardMode"
    static let quickLatencyTestKey = "newDeviceQuickLatencyTest"

    private static let base = ConnectionProfile()
    static let qualityPreset = base.qualityPreset
    static let autoReconnect = base.reconnect.enabled
    /// Auto-wake needs a MAC address, so it is switched on once one is filled in.
    static let wakeWhenMAC = false
    static let keyboardMode: KeyboardMode = .text
    static let quickLatencyTest = base.experience.quickLatencyTest

    static func apply(to profile: inout ConnectionProfile, defaults: UserDefaults = .standard) {
        if let raw = defaults.string(forKey: qualityPresetKey), let preset = QualityPreset(rawValue: raw) {
            profile.qualityPreset = preset
        }
        if defaults.object(forKey: autoReconnectKey) != nil {
            profile.reconnect.enabled = defaults.bool(forKey: autoReconnectKey)
        }
        profile.experience.keyboardMode = selectedKeyboardMode(defaults)
        if defaults.object(forKey: quickLatencyTestKey) != nil {
            profile.experience.quickLatencyTest = defaults.bool(forKey: quickLatencyTestKey)
        }
        if wakesWhenMACIsSet(defaults), profile.wake.macAddress != nil { profile.wake.wakeBeforeConnect = true }
    }

    static func wakesWhenMACIsSet(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: wakeWhenMACKey) == nil ? wakeWhenMAC : defaults.bool(forKey: wakeWhenMACKey)
    }

    static func selectedKeyboardMode(_ defaults: UserDefaults = .standard) -> KeyboardMode {
        defaults.string(forKey: keyboardModeKey).flatMap(KeyboardMode.init(rawValue:)) ?? keyboardMode
    }
}
