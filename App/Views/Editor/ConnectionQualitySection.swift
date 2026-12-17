import SoleilCore
import SwiftUI

struct SpeedTestContext {
    var controlPath: String?
    var autoDetect: EngineAutoDetect?

    init(controlPath: String? = nil, autoDetect: EngineAutoDetect? = nil) {
        self.controlPath = controlPath
        self.autoDetect = autoDetect
    }
}

struct ConnectionQualitySection: View {
    @Binding var profile: ConnectionProfile
    let store: MetricsStore
    var context: (ConnectionProfile, Route?) -> SpeedTestContext
    @State private var showingTest = false

    var body: some View {
        Section {
            Picker("预设", selection: $profile.experience.visualEffects.preset) {
                ForEach(VisualEffects.Preset.allCases, id: \.self) { preset in
                    Text(preset.title).tag(preset)
                }
            }
            if profile.experience.visualEffects.preset == .custom {
                Toggle("字体平滑（ClearType）", isOn: $profile.experience.visualEffects.fontSmoothing)
                Toggle("拖动时显示窗口内容", isOn: $profile.experience.visualEffects.windowDrag)
                Toggle("菜单和窗口动画", isOn: $profile.experience.visualEffects.menuAnimations)
                Toggle("视觉主题", isOn: $profile.experience.visualEffects.themes)
                Toggle("桌面壁纸", isOn: $profile.experience.visualEffects.wallpaper)
                .help("主要适用于 Windows 远程桌面")
                Toggle("桌面合成", isOn: $profile.experience.visualEffects.desktopComposition)
                .help("主要适用于 Windows 远程桌面")
            }
        } header: {
            Text("视觉效果")
        }
        Section {
            Toggle("保存图像缓存，加快重连", isOn: $profile.experience.persistBitmapCache)
        }
        Section("测速") {
            Button("测速并推荐…") { showingTest = true }
            Toggle("连接前快速测速", isOn: $profile.experience.quickLatencyTest)
                .help("测量当前路线的延迟")
        }
        .sheet(isPresented: $showingTest) {
            ConnectionSpeedTestView(profile: profile, store: store, context: context) { recommendation, routeID in
                recommendation.apply(to: &profile, routeID: routeID)
            }
        }
    }
}
