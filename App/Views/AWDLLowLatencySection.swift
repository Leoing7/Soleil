import SoleilCore
import SwiftUI

/// 设置 › 连接 › Wi-Fi 低延迟.
struct AWDLLowLatencySection: View {
    @AppStorage(AppSettingsKey.awdlLowLatency) private var enabled = false
    @State private var confirmsRemoval = false
    private let controller = AWDLLowLatencyController.shared

    var body: some View {
        Section {
            Toggle("远程会话期间关闭 AWDL", isOn: Binding(get: { enabled }, set: setEnabled))
                .disabled(controller.authorizing)
                .help("减少 Wi-Fi 周期性延迟尖峰")
            LabeledContent("状态") {
                Text(status)
                    .foregroundStyle(controller.lastError == nil ? SoleilTheme.secondaryText : SoleilTheme.warning)
            }
            if controller.installed {
                Button("移除授权…") { confirmsRemoval = true }
                    .disabled(controller.authorizing)
                    .confirmationDialog("移除 AWDL 授权？", isPresented: $confirmsRemoval, titleVisibility: .visible) {
                        Button("移除", role: .destructive) {
                            enabled = false
                            Task { await controller.removeAuthorization() }
                        }
                    } message: {
                        Text("会删除 \(AWDLLowLatency.sudoersPath)，并重新打开 AWDL。需要输入管理员密码。")
                    }
            }
        } header: {
            Text("Wi-Fi 低延迟")
        } footer: {
            Text("""
            只在通过 Wi-Fi 连接时生效，最后一个会话结束或退出 Soleil 后自动恢复。\
            关闭期间隔空投送、隔空播放、随航、通用控制和 iPhone 镜像不可用。\
            第一次打开时需要输入一次管理员密码，之后 Soleil 只能执行“ifconfig awdl0 down”和“up”这两条命令。
            """)
        }
    }

    private var status: String {
        if let error = controller.lastError { return error }
        if controller.authorizing { return "等待管理员授权…" }
        guard enabled else { return controller.holdingDown ? "正在恢复 AWDL…" : "未开启" }
        guard controller.installed else { return "需要授权" }
        if controller.holdingDown { return "已关闭 AWDL（会话进行中）" }
        if !controller.onWiFi { return "当前没有使用 Wi-Fi，不需要关闭" }
        return controller.sessionActive ? "正在关闭 AWDL…" : "会话开始后关闭 AWDL"
    }

    private func setEnabled(_ value: Bool) {
        guard value, !controller.installed else {
            enabled = value
            controller.tick()
            return
        }
        Task {
            if await controller.authorize() {
                enabled = true
                controller.tick()
            }
        }
    }
}
