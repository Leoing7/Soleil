import SoleilCore
import SwiftUI

/// One run of 测试连接 on the draft as it was when the button was pressed.
struct EditorTestRun: Equatable {
    let id = UUID()
    /// The normalized draft, to tell when the form has changed since.
    let draft: ConnectionProfile
    /// The profile of the route a connection would pick now.
    let actual: ConnectionProfile
    let controlPath: String?
}

/// 诊断连接's checks shown inside the editor, without saving. SSH steps never ask for a
/// password (BatchMode); a password route uses a running session's connection or is skipped.
struct EditorConnectionTest: View {
    let run: EditorTestRun
    /// The form no longer matches what was tested.
    let isStale: Bool
    let onRerun: () -> Void
    let onClose: () -> Void

    @State private var steps: [ConnectionDiagnosticStep.ID: ConnectionDiagnosticStep] = [:]
    @State private var running = true

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("测试连接").font(.headline)
                if running {
                    ProgressView().controlSize(.small)
                } else {
                    Text(summary)
                        .foregroundStyle(failed == 0 ? SoleilTheme.reachabilityOnline : SoleilTheme.danger)
                }
                if isStale {
                    Text("设置已改动，结果可能不准")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.warning)
                }
                Spacer()
                Button("重新测试", action: onRerun).disabled(running)
                Button("收起", action: onClose)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(ConnectionDiagnosticStep.ID.allCases, id: \.self) { id in
                        row(id)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 190)
        }
        .padding(12)
        .background(Color.primary.opacity(0.04))
        .task {
            await ConnectionDiagnostics.run(profile: run.actual, controlPath: run.controlPath) { step in
                await MainActor.run { steps[step.id] = step }
            }
            if !Task.isCancelled { running = false }
        }
    }

    private var failed: Int { steps.values.filter { $0.status == .failed }.count }

    private var summary: String {
        failed == 0 ? "全部通过" : "\(failed) 项未通过"
    }

    private func row(_ id: ConnectionDiagnosticStep.ID) -> some View {
        let step = steps[id]
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: DiagnosticStepStyle.icon(step?.status))
                .foregroundStyle(DiagnosticStepStyle.color(step?.status))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(id.title).fontWeight(.medium)
                    if let step {
                        Text("\(step.elapsedMilliseconds) ms")
                            .font(.caption)
                            .monospacedDigit()
                            .foregroundStyle(SoleilTheme.secondaryText)
                    }
                }
                if let step {
                    Text(step.detail)
                        .font(.callout)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if step.status == .failed, let suggestion = step.suggestion {
                        Text(suggestion)
                            .font(.caption)
                            .foregroundStyle(SoleilTheme.secondaryText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if step.localNetworkDenied {
                        Button("打开系统设置", action: LocalNetworkPrivacy.openSettings)
                            .controlSize(.small)
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The step icons and colors shared by 诊断连接 and the editor's test.
enum DiagnosticStepStyle {
    static func icon(_ status: ConnectionDiagnosticStep.Status?) -> String {
        switch status {
        case .passed: "checkmark.circle.fill"
        case .failed: "xmark.circle.fill"
        case .skipped: "minus.circle"
        case nil: "circle"
        }
    }

    static func color(_ status: ConnectionDiagnosticStep.Status?) -> Color {
        switch status {
        case .passed: SoleilTheme.reachabilityOnline
        case .failed: SoleilTheme.danger
        case .skipped, nil: SoleilTheme.secondaryText
        }
    }
}
