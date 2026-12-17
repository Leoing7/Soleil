import SoleilCore
import SwiftUI

struct ScrollSpeedControl: View {
    @Binding var speed: Double
    let bundled: Bool

    var body: some View {
        Slider(value: $speed, in: ExperienceOptions.scrollSpeedRange, step: 0.1) {
            Text("滚动速度")
        } minimumValueLabel: {
            Text("0.5×")
        } maximumValueLabel: {
            Text("3×")
        }
        .accessibilityValue(speed.formatted(.number.precision(.fractionLength(1))) + "×")
        .help(speed.formatted(.number.precision(.fractionLength(1))) + "×")
        .disabled(!bundled)
    }
}

struct NetworkTuningSection: View {
    @Binding var profile: ConnectionProfile
    let bundled: Bool
    /// A fold-out on the 安全与网络 page.
    var fold: FoldState = .open

    private var summary: String {
        let tuning = profile.experience.networkTuning
        let on = [tuning.sshDisableCompression, tuning.sshPreferLowLatencyCiphers, tuning.sshInteractiveQoS,
                  tuning.rdpInteractiveQoS, profile.experience.experimentalUDP].filter { $0 }.count
        return on == 0 ? "全部关闭" : "已开启 \(on) 项"
    }

    private var hasDirectRoute: Bool { profile.effectiveRoutes.contains { $0.enabled && $0.mode == .direct } }
    private var hasTunnelRoute: Bool { profile.effectiveRoutes.contains { $0.enabled && $0.mode == .sshTunnel } }

    var body: some View {
        FoldedSection("网络调优", summary: summary, fold: fold) {
            Toggle("关闭 SSH 隧道压缩", isOn: $profile.experience.networkTuning.sshDisableCompression)
                .disabled(!hasTunnelRoute)
            Toggle("优先选择低延迟的 SSH 加密算法", isOn: $profile.experience.networkTuning.sshPreferLowLatencyCiphers)
                .disabled(!hasTunnelRoute)
            Toggle("标记 SSH 隧道为交互式流量", isOn: $profile.experience.networkTuning.sshInteractiveQoS)
                .disabled(!hasTunnelRoute)
            Toggle("标记 RDP 直连为交互式流量", isOn: $profile.experience.networkTuning.rdpInteractiveQoS)
                .disabled(!hasDirectRoute || !bundled)
                .help(bundled ? "将直连流量标记为交互式" : "此选项需要内置引擎")
            Toggle("尝试 UDP 传输（实验）", isOn: $profile.experience.experimentalUDP)
                .disabled(!hasDirectRoute || !bundled)
                .help(bundled ? "仅直连" : "此选项需要内置引擎")
        }
    }
}
