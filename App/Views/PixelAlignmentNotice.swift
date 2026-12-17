import SoleilCore
import SwiftUI

struct PixelAlignmentNotice: View {
    let alignment: PixelAlignment
    var compact = false
    var repair: (() -> Void)?
    var canRepair = false

    var body: some View {
        HStack(spacing: SoleilTheme.monitorCompactSpacing) {
            if !compact {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(SoleilTheme.warning)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: compact ? 0 : SoleilTheme.monitorMetricSpacing) {
                Text("画面正在缩放，会发虚")
                    .fontWeight(.semibold)
                    .foregroundStyle(SoleilTheme.warning)
                Text("远程 \(alignment.remote.width)×\(alignment.remote.height) · 窗口 \(alignment.window.width)×\(alignment.window.height)")
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 0)
            if let repair {
                Button("修正", action: repair)
                    .controlSize(.small)
                    .disabled(!canRepair)
                    .help(canRepair ? "让远程画面与窗口像素对齐" : "仅已连接的内置引擎支持")
            }
        }
        .font(compact ? .caption2 : .callout)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
