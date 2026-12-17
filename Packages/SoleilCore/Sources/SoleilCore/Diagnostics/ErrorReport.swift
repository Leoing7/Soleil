import Foundation

/// The text "复制错误信息" puts on the clipboard, to paste into a bug report or a chat: the
/// device, the error, code and tag, the engine's message, the conclusion and the last 50 log lines.
/// Engine output is redacted when it is read (`EngineLogRedactor`); the passwords a failed attempt still
/// holds for its retry are removed once more, so no password can reach the clipboard.
public enum ErrorReport {
    public static let logLines = 50
    public static let hidden = "‹已隐藏›"

    /// 131, 141, 147: the machine or the path to it did not answer.
    public static func isNetworkFailure(_ error: SessionError) -> Bool {
        [131, 141, 147].contains(error.code)
    }

    public static func text(device: String, error: SessionError, finding: DiagnosticFinding?,
                            logTail: [String], hiding secrets: [String] = []) -> String {
        var lines = ["Soleil 连接失败：\(device)", error.title]
        if !error.detail.isEmpty { lines.append(error.detail) }
        if error.code >= 0 { lines.append(error.tag.map { "错误码 \(error.code) · \($0)" } ?? "错误码 \(error.code)") }
        if let message = error.engineMessage, !message.isEmpty { lines.append("引擎信息：\(message)") }
        if let finding {
            lines += ["", "结论：\(finding.title)", finding.detail, "建议：\(finding.suggestion)"]
        }
        let tail = logTail.suffix(logLines)
        if !tail.isEmpty {
            lines += ["", "会话日志（最后 \(tail.count) 行）：", "```"] + tail + ["```"]
        }
        // Longest first, so a password that contains another one is hidden whole.
        return secrets.filter { !$0.isEmpty }.sorted { $0.count > $1.count }
            .reduce(lines.joined(separator: "\n")) { $0.replacingOccurrences(of: $1, with: hidden) }
    }
}
