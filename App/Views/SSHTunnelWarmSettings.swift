import SwiftUI

struct SSHTunnelWarmSettings: View {
    @AppStorage(AppSettingsKey.prewarmSSHTunnels)
    private var prewarm = AppSettings.defaultPrewarmSSHTunnels
    @AppStorage(AppSettingsKey.sshTunnelRetentionMinutes)
    private var retention = AppSettings.defaultSSHTunnelRetentionMinutes

    var body: some View {
        Section {
            Toggle("预热可直接登录的 SSH 隧道", isOn: $prewarm)
                
            Stepper("会话结束后保留隧道 \(retention) 分钟", value: $retention,
                    in: AppSettings.sshTunnelRetentionMinutesRange)
                .help("0 分钟：会话结束时关闭")
        } header: {
            Text("SSH 隧道")
        }
    }
}
