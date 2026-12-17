import SoleilCore
import SwiftUI

/// 设置 › 连接 › 新设备的默认设置. Applies when a device is created; each device can still
/// change its own in the editor.
struct NewDeviceDefaultsSection: View {
    @AppStorage(NewDeviceDefaults.qualityPresetKey) private var qualityPreset = NewDeviceDefaults.qualityPreset
    @AppStorage(NewDeviceDefaults.autoReconnectKey) private var autoReconnect = NewDeviceDefaults.autoReconnect
    @AppStorage(NewDeviceDefaults.wakeWhenMACKey) private var wakeWhenMAC = NewDeviceDefaults.wakeWhenMAC
    @AppStorage(NewDeviceDefaults.keyboardModeKey) private var keyboardMode = NewDeviceDefaults.keyboardMode
    @AppStorage(NewDeviceDefaults.quickLatencyTestKey) private var quickLatencyTest = NewDeviceDefaults.quickLatencyTest
    @AppStorage(AppSettingsKey.engineSource) private var engineSource: EngineSource = .bundled

    var body: some View {
        Section {
            Picker("画质", selection: $qualityPreset) {
                ForEach(QualityPreset.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            Toggle("断线后自动重连", isOn: $autoReconnect)
            Toggle("有 MAC 地址时连接前自动唤醒", isOn: $wakeWhenMAC)
            KeyboardModePicker(selection: $keyboardMode, usesBundledEngine: engineSource == .bundled)
            Toggle("连接前快速测速", isOn: $quickLatencyTest)
        } header: {
            Text("新设备的默认设置")
                .help("用于新添加的设备")
        }
    }
}
