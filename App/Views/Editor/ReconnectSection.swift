import SoleilCore
import SwiftUI

struct ReconnectSection: View {
    @Binding var options: ReconnectOptions
    /// A fold-out on the 连接 page.
    var fold: FoldState = .open

    var body: some View {
        FoldedSection("断线重连", summary: options.enabled ? "开 · 最多 \(options.maxRetries) 次" : "关", fold: fold) {
            Toggle("断线后自动重连", isOn: $options.enabled)
                .help("注销或手动断开时结束连接")
            Stepper("最多尝试 \(options.maxRetries) 次", value: $options.maxRetries,
                    in: ReconnectOptions.retryRange)
                .disabled(!options.enabled)
        }
    }
}
