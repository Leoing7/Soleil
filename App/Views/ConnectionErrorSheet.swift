import AppKit
import SoleilCore
import SwiftUI

struct ConnectionErrorSheet: View {
    let failure: SessionFailure
    let onRecover: () -> Void
    let onEdit: () -> Void
    let onClose: () -> Void
    var onConnectAnyway: (() -> Void)?
    var onPerformanceMonitor: (() -> Void)?
    var onDiagnose: (() -> Void)?
    var onExportDiagnostics: (() -> Void)?
    /// Wakes the device first; offered when it has a MAC address.
    var onWakeAndRetry: (() -> Void)?
    /// Waits for the network and the device, then connects (131, 141, 147).
    var onRetryWhenNetworkReturns: (() -> Void)?
    var strongestFinding: DiagnosticFinding?
    /// Rescue actions when SSH answers but the remote desktop service does not.
    var rescue: AnyView?

    @State private var showsLog = false
    @State private var copied = false

    private var error: SessionError { failure.error }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            // The conclusion comes first; the error, its code and the log follow.
            if let strongestFinding {
                ConclusionBox(finding: strongestFinding)
            }

            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: strongestFinding == nil ? 30 : 22))
                    .foregroundStyle(SoleilTheme.warning)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 6) {
                    Text(error.title)
                        .font(strongestFinding == nil ? .headline : .subheadline.weight(.semibold))
                    Text(error.detail)
                        .fixedSize(horizontal: false, vertical: true)
                    if let deadline = failure.reconnectDeadline {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            let seconds = max(0, Int(ceil(deadline.timeIntervalSince(context.date))))
                            Text("网络恢复后自动重新连接（剩余 \(seconds) 秒）")
                                .foregroundStyle(SoleilTheme.warning)
                        }
                    }
                    if let codeLine {
                        Text(codeLine)
                            .font(SoleilTheme.monospaced)
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .textSelection(.enabled)
                    }
                }
            }

            if let rescue { rescue }

            if let message = error.engineMessage, !message.isEmpty {
                DisclosureGroup("错误详情") {
                    Text(message)
                        .font(SoleilTheme.monospaced)
                        .textSelection(.enabled)
                }
            }
            if !failure.logTail.isEmpty {
                DisclosureGroup("会话日志（最后 \(failure.logTail.count) 行）", isExpanded: $showsLog) {
                    ScrollView {
                        Text(failure.logTail.joined(separator: "\n"))
                            .font(SoleilTheme.monospaced)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(8)
                    }
                    .frame(height: 180)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                }
            }

            ViewThatFits(in: .horizontal) {
                HStack {
                    toolButtons()
                    Spacer(minLength: 0)
                }
                VStack(alignment: .leading, spacing: 8) {
                    HStack { toolButtons(upTo: 2) }
                    HStack { toolButtons(from: 2) }
                }
            }

            HStack {
                Spacer()
                if failure.reconnectDeadline != nil {
                    Button("取消自动重连", role: .cancel, action: onClose)
                        .keyboardShortcut(.cancelAction)
                } else {
                    if failure.offersLocalNetworkSettings {
                        Button("打开系统设置", action: LocalNetworkPrivacy.openSettings)
                    }
                    if error.action != .editConnection {
                        Button("编辑连接", action: onEdit)
                    }
                    Button("关闭", role: .cancel, action: onClose)
                        .keyboardShortcut(.cancelAction)
                    if let onConnectAnyway {
                        Button("仍然连接", action: onConnectAnyway)
                    }
                    if let onWakeAndRetry {
                        Button("唤醒后重试", action: onWakeAndRetry)
                            .help("设备没有应答时先发送唤醒包")
                    }
                    if let onRetryWhenNetworkReturns {
                        Button("网络恢复后自动重试", action: onRetryWhenNetworkReturns)
                            .help("最多等待 \(ReconnectPolicy.recoverySeconds / 60) 分钟")
                    }
                    Button(recoverTitle, action: onRecover)
                        .keyboardShortcut(.defaultAction)
                }
            }
        }
        .padding(20)
        .frame(width: SoleilTheme.errorSheetWidth)
        .interactiveDismissDisabled(failure.reconnectDeadline != nil)
    }

    private struct Tool {
        let title: String
        var help: String?
        let action: () -> Void
    }

    /// The secondary actions, in order; the narrow layout splits them over two rows.
    private var tools: [Tool] {
        var tools: [Tool] = []
        if let onDiagnose { tools.append(Tool(title: "诊断连接…", help: "逐项检查网络、端口、SSH 和远程桌面", action: onDiagnose)) }
        tools.append(Tool(title: copied ? "已复制" : "复制错误信息",
                          help: "复制错误和会话日志", action: copyReport))
        if let onPerformanceMonitor { tools.append(Tool(title: "性能监视器", action: onPerformanceMonitor)) }
        if let onExportDiagnostics { tools.append(Tool(title: "导出诊断包…", action: onExportDiagnostics)) }
        if let url = failure.logFileURL {
            tools.append(Tool(title: "在访达中显示日志") { NSWorkspace.shared.activateFileViewerSelecting([url]) })
        }
        return tools
    }

    private func toolButtons(from start: Int = 0, upTo end: Int? = nil) -> some View {
        let all = tools
        let range = min(start, all.count)..<min(end ?? all.count, all.count)
        return ForEach(Array(all[range].enumerated()), id: \.offset) { _, tool in
            if let help = tool.help {
                Button(tool.title, action: tool.action).help(help)
            } else {
                Button(tool.title, action: tool.action)
            }
        }
    }

    private func copyReport() {
        let text = ErrorReport.text(device: failure.profileName, error: error, finding: strongestFinding,
                                    logTail: failure.logTail,
                                    hiding: [failure.password, failure.sshPassword].compactMap { $0 })
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = true
        Task {
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
    }

    private var codeLine: String? {
        guard error.code >= 0 else { return nil }
        if let tag = error.tag { return "错误码 \(error.code) · \(tag)" }
        return "错误码 \(error.code)"
    }

    private var recoverTitle: String {
        switch error.action {
        case .retry: return "重试"
        case .reenterPassword: return "重新输入密码"
        case .reenterSSHPassword: return "重新输入 SSH 密码"
        case .editConnection: return "编辑连接"
        case .certificatePrompt: return "查看证书并重试"
        }
    }
}

/// The automatic conclusion in one or two sentences, with its suggestion.
private struct ConclusionBox: View {
    let finding: DiagnosticFinding

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Label(finding.title, systemImage: "lightbulb.fill")
                .font(.headline)
                .foregroundStyle(color)
            Text(finding.detail)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            Text(finding.suggestion)
                .foregroundStyle(SoleilTheme.secondaryText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(color.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("结论：\(finding.title)。\(finding.detail) \(finding.suggestion)")
    }

    private var color: Color {
        switch finding.severity {
        case .critical: SoleilTheme.danger
        case .warning: SoleilTheme.warning
        case .note: SoleilTheme.secondaryText
        }
    }
}

#if DEBUG
#Preview {
    ConnectionErrorSheet(
        failure: SessionFailure(
            profileID: UUID(), profileName: "书房台式机",
            error: SessionError(code: 141, tag: "CONNECT_FAILED", title: "无法连接到 192.168.50.20:3389",
                                detail: "请确认远程电脑已开机、允许远程桌面连接，且网络可达。", action: .retry,
                                engineMessage: "connect failed"),
            logTail: ["[12:00:01] connecting", "[12:00:04] ERRCONNECT_CONNECT_TRANSPORT_FAILED"],
            logFileURL: nil, password: nil),
        onRecover: {}, onEdit: {}, onClose: {}, onDiagnose: {}, onWakeAndRetry: {}, onRetryWhenNetworkReturns: {})
}
#endif
