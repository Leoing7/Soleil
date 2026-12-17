import AppKit
import SoleilCore
import SwiftUI

struct ConnectionDiagnosticsView: View {
    let profile: ConnectionProfile
    var controlPath: String? = nil
    var diagnosticSelection: SessionRouteSelection? = nil
    var speedTestStore = MetricsStore()
    var speedTestContext: ((ConnectionProfile, Route?) -> SpeedTestContext)? = nil
    var onApplyQuality: ((QualityRecommendation, UUID?) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @State private var steps: [ConnectionDiagnosticStep.ID: ConnectionDiagnosticStep] = [:]
    @State private var attempt = 0
    @State private var running = true
    @State private var showingSpeedTest = false

    private var selected: SessionRouteSelection? { diagnosticSelection ?? SessionRouteSelection.preview(for: profile) }

    private var speedTestProfile: ConnectionProfile {
        var presentation = profile
        if let routeID = selected?.route?.id { presentation.preferredRouteID = routeID }
        return presentation
    }

    /// Checks that ran (or are still running), in their order.
    private var checked: [ConnectionDiagnosticStep.ID] {
        ConnectionDiagnosticStep.ID.allCases.filter { steps[$0]?.status != .skipped }
    }

    /// Checks the current route does not use: listed apart, so they don't read as steps after the green ones.
    private var notApplicable: [ConnectionDiagnosticStep] {
        ConnectionDiagnosticStep.ID.allCases.compactMap { steps[$0] }.filter { $0.status == .skipped }
    }

    private var failures: Int { steps.values.filter { $0.status == .failed }.count }

    var body: some View {
        VStack(alignment: .leading, spacing: SoleilTheme.monitorCompactSpacing) {
            summary
            ScrollView {
                VStack(alignment: .leading, spacing: SoleilTheme.monitorSpacing) {
                    VStack(spacing: 0) {
                        ForEach(Array(checked.enumerated()), id: \.element) { index, id in
                            if index > 0 { Divider().padding(.leading, 34) }
                            row(id)
                        }
                    }
                    .background(SoleilTheme.cardBackground, in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
                    if !notApplicable.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("当前路线用不到").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            ForEach(notApplicable, id: \.id) { step in
                                HStack(alignment: .firstTextBaseline, spacing: 6) {
                                    Image(systemName: "minus.circle").foregroundStyle(.tertiary)
                                    Text(step.id.title)
                                    Text(step.detail).foregroundStyle(.secondary).lineLimit(2)
                                }
                                .font(.callout)
                                .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.horizontal, 4)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Button("重新检查") { attempt += 1 }.disabled(running)
                Button("拷贝结果", action: copy).disabled(running || steps.isEmpty)
                Button("测速并推荐…") { showingSpeedTest = true }.disabled(running)
                Spacer()
                Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
            }
        }
        .padding()
        .frame(width: SoleilTheme.editorSize.width, height: SoleilTheme.editorSize.height)
        .sheet(isPresented: $showingSpeedTest) {
            ConnectionSpeedTestView(profile: speedTestProfile, store: speedTestStore, context: speedTestContext ?? { resolved, route in
                SpeedTestContext(controlPath: route == nil && resolved.tunnel.enabled ? controlPath : nil)
            }, onApply: onApplyQuality)
        }
        .task(id: attempt) {
            running = true
            steps = [:]
            let target = selected
            let actual = target?.actual ?? profile
            let path = if let speedTestContext {
                speedTestContext(actual, target?.route).controlPath
            } else {
                controlPath
            }
            await ConnectionDiagnostics.run(profile: actual, controlPath: path) { step in
                await MainActor.run { steps[step.id] = step }
            }
            if !Task.isCancelled { running = false }
        }
    }

    /// One line on top: still checking, everything passed, or how many checks failed.
    private var summary: some View {
        let target = selected?.actual ?? profile
        let (title, symbol, color): (String, String, Color) =
            if running { ("正在检查…", "hourglass", SoleilTheme.secondaryText) }
            else if failures > 0 { ("\(failures) 项检查没有通过", "xmark.octagon.fill", .red) }
            else { ("可以连接", "checkmark.seal.fill", .green) }
        return HStack(spacing: SoleilTheme.monitorCompactSpacing) {
            Image(systemName: symbol).font(.title2).foregroundStyle(color)
            VStack(alignment: .leading, spacing: 2) {
                Text("诊断连接 · \(title)").font(.headline)
                Text("\(target.host):\(String(target.port))").font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if running { ProgressView().controlSize(.small) }
        }
    }

    private func row(_ id: ConnectionDiagnosticStep.ID) -> some View {
        let step = steps[id]
        return HStack(alignment: .top, spacing: SoleilTheme.monitorCompactSpacing) {
            Group {
                if step == nil {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: icon(step?.status)).foregroundStyle(color(step?.status))
                }
            }
            .frame(width: 18, height: 18)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(id.title).fontWeight(.medium)
                    Spacer()
                    if let step {
                        Text("\(step.elapsedMilliseconds) ms").font(.callout.monospacedDigit())
                            .foregroundStyle(SoleilTheme.secondaryText)
                    }
                }
                if let step {
                    Text(step.detail).foregroundStyle(.secondary).textSelection(.enabled)
                    if let suggestion = step.suggestion {
                        Text(suggestion).font(.caption).foregroundStyle(SoleilTheme.secondaryText)
                    }
                    if step.localNetworkDenied {
                        Button("打开系统设置", action: LocalNetworkPrivacy.openSettings)
                    }
                } else {
                    Text("检查中…").foregroundStyle(.tertiary)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func icon(_ status: ConnectionDiagnosticStep.Status?) -> String { DiagnosticStepStyle.icon(status) }

    private func color(_ status: ConnectionDiagnosticStep.Status?) -> Color { DiagnosticStepStyle.color(status) }

    private func copy() {
        let lines = ConnectionDiagnosticStep.ID.allCases.compactMap { id -> String? in
            guard let step = steps[id] else { return nil }
            let symbol = step.status == .passed ? "✓" : step.status == .failed ? "✗" : "–"
            return "\(symbol) \(id.title) · \(step.elapsedMilliseconds) ms\n\(step.detail)" +
                (step.suggestion.map { "\n" + $0 } ?? "")
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(lines.joined(separator: "\n\n"), forType: .string)
    }
}
