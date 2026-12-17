import Foundation
import SoleilCore

/// UserDefaults keys shared by `@AppStorage` in views and the coordinator.
enum AppSettingsKey {
    static let engineSource = "engineSource"
    static let customEnginePath = "customEnginePath"
    static let deviceLayout = "deviceLayout"
    static let showsDeviceReachability = "showsDeviceReachability"
    static let metricsRetentionDays = "metricsRetentionDays"
    static let screenshotDestination = "screenshotDestination"
    /// Wi-Fi low-latency mode: keep awdl0 down during remote sessions.
    static let awdlLowLatency = "awdlLowLatency"
    static let powerQualityEnabled = "powerQualityEnabled"
    static let powerQualityForLowPowerMode = "powerQualityForLowPowerMode"
    static let powerQualityOnBattery = "powerQualityOnBattery"
    static let powerQualityForLowBattery = "powerQualityForLowBattery"
    static let prewarmSSHTunnels = "prewarmSSHTunnels"
    static let sshTunnelRetentionMinutes = "sshTunnelRetentionMinutes"
    static let accentStyle = "accentStyle"
    /// The grid's order (`DeviceSort`), the table's sort column ("latency:desc") and its
    /// column customization (JSON).
    static let deviceSort = "deviceSort"
    static let deviceTableSort = "deviceTableSort"
    static let deviceTableColumns = "deviceTableColumns"
    /// The device editor's last size, in points.
    static let editorWidth = "editorWidth"
    static let editorHeight = "editorHeight"
    /// `CloseWindowAction`.
    static let closeWindowAction = "closeWindowAction"
    /// 精简界面: solid surfaces instead of glass, and no motion (as under Reduce Motion), to spare
    /// the GPU. Read through `soleilGlass(in:)` and `@SoleilReduceMotion`.
    static let leanInterface = "leanInterface"
}

enum DeviceLayout: String, CaseIterable {
    case grid, list
}

enum ScreenshotDestination: String, CaseIterable {
    case clipboard, desktop

    var title: String {
        switch self {
        case .clipboard: return "剪贴板"
        case .desktop: return "桌面"
        }
    }
}

enum AppSettings {
    static let defaultShowsDeviceReachability = true
    static let defaultMetricsRetentionDays = 30
    static let defaultPowerQualityEnabled = false
    static let defaultPowerQualityForLowPowerMode = true
    static let defaultPowerQualityOnBattery = false
    static let defaultPowerQualityForLowBattery = false
    static let defaultPrewarmSSHTunnels = true
    static let defaultSSHTunnelRetentionMinutes = 3
    static let sshTunnelRetentionMinutesRange = 0...10

    static var powerQualityPolicy: PowerQualityPolicy {
        let preferences = UserDefaults.standard
        return PowerQualityPolicy(
            enabled: preferences.object(forKey: AppSettingsKey.powerQualityEnabled) as? Bool
                ?? defaultPowerQualityEnabled,
            forLowPowerMode: preferences.object(forKey: AppSettingsKey.powerQualityForLowPowerMode) as? Bool
                ?? defaultPowerQualityForLowPowerMode,
            onBattery: preferences.object(forKey: AppSettingsKey.powerQualityOnBattery) as? Bool
                ?? defaultPowerQualityOnBattery,
            forLowBattery: preferences.object(forKey: AppSettingsKey.powerQualityForLowBattery) as? Bool
                ?? defaultPowerQualityForLowBattery
        )
    }

    static var prewarmSSHTunnels: Bool {
        UserDefaults.standard.object(forKey: AppSettingsKey.prewarmSSHTunnels) as? Bool ?? defaultPrewarmSSHTunnels
    }

    static var sshTunnelRetentionMinutes: Int {
        let minutes = UserDefaults.standard.object(forKey: AppSettingsKey.sshTunnelRetentionMinutes) as? Int
            ?? defaultSSHTunnelRetentionMinutes
        return min(sshTunnelRetentionMinutesRange.upperBound, max(sshTunnelRetentionMinutesRange.lowerBound, minutes))
    }

    static var metricsRetentionDays: Int {
        UserDefaults.standard.object(forKey: AppSettingsKey.metricsRetentionDays) as? Int
            ?? defaultMetricsRetentionDays
    }

    static var screenshotDestination: ScreenshotDestination {
        UserDefaults.standard.string(forKey: AppSettingsKey.screenshotDestination)
            .flatMap(ScreenshotDestination.init(rawValue:)) ?? .clipboard
    }

    static var showsDeviceReachability: Bool {
        UserDefaults.standard.object(forKey: AppSettingsKey.showsDeviceReachability) as? Bool
            ?? defaultShowsDeviceReachability
    }

    static var engineSource: EngineSource {
        UserDefaults.standard.string(forKey: AppSettingsKey.engineSource)
            .flatMap(EngineSource.init(rawValue:)) ?? .bundled
    }

    static var customEnginePath: String {
        UserDefaults.standard.string(forKey: AppSettingsKey.customEnginePath) ?? ""
    }

    static func engineLocator() -> EngineLocator {
        EngineLocator(appBundleURL: Bundle.main.bundleURL)
    }

    static func resolveEngine() -> Result<URL, EngineLocatorError> {
        engineLocator().resolve(source: engineSource, customPath: customEnginePath)
    }
}
