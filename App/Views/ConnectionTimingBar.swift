import SoleilCore
import SwiftUI

struct ConnectionTimingBar: View {
    let timing: ConnectionTiming

    var body: some View {
        let segments = timing.segments
        let duration = segments.reduce(0.0) { $0 + Double($1.milliseconds) }
        if duration > 0 {
            VStack(alignment: .leading, spacing: 4) {
                if let frame = timing.firstFrameMilliseconds {
                    Text("首帧 \(frame) ms").font(.caption)
                }
                GeometryReader { geometry in
                    HStack(spacing: 0) {
                        ForEach(Array(segments.enumerated()), id: \.element.id) { index, segment in
                            Rectangle()
                                .fill(SoleilTheme.accent.opacity(index.isMultiple(of: 2) ? 0.8 : 0.38))
                                .frame(width: geometry.size.width * Double(segment.milliseconds) / duration)
                        }
                    }
                    .clipShape(Capsule())
                }
                .frame(height: 6)
            }
            .help(segments.map { "\(title($0.id)) \($0.milliseconds) ms" }.joined(separator: " · "))
            .accessibilityLabel(segments.map { "\(title($0.id)) \($0.milliseconds) 毫秒" }.joined(separator: "，"))
        }
    }

    private func title(_ id: String) -> String {
        switch id {
        case "route": "选路与地址预选"
        case "wake": "唤醒"
        case "keychain": "钥匙串"
        case "ssh": timing.reusedSSH ? "复用 SSH" : "建立 SSH"
        case "other-preparation": "其他准备"
        case "resolving-address": "引擎准备"
        case "tcp-connected": "地址解析与 TCP"
        case "tls-completed": "TLS"
        case "nla-completed": "NLA"
        case "capabilities-completed": "能力交换"
        case "first-frame": "显示首帧"
        default: id
        }
    }
}
