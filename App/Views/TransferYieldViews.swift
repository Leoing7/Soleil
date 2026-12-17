import SoleilCore
import SwiftUI

/// Shown above the transfer list while transfers give way to a session.
struct TransferYieldBanner: View {
    let cap: Double
    let session: String?
    let onSkip: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "tortoise")
                .foregroundStyle(SoleilTheme.secondaryText)
            Text("为会话让出带宽，当前限速 \(TransferPriority.rateTitle(cap))")
                .font(.caption)
                .help(session.map { "“\($0)”的会话正在使用这条线路" } ?? "")
            Spacer()
            Button("这次不限速", action: onSkip)
                .controlSize(.small)
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
    }
}

/// The per-device choice in the editor.
struct TransferPrioritySection: View {
    @Binding var priority: TransferPriority
    @Binding var rate: Int

    var body: some View {
        Section {
            Picker("传输时", selection: $priority) {
                ForEach(TransferPriority.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            
            if priority == .fixed {
                Picker("限速", selection: $rate) {
                    ForEach(choices, id: \.self) { Text(TransferPriority.rateTitle(Double($0))).tag($0) }
                }
            }
        }
    }

    /// The offered caps, plus a value from elsewhere (a backup) so the picker never shows blank.
    private var choices: [Int] {
        TransferPriority.rateChoices.contains(rate) ? TransferPriority.rateChoices
            : (TransferPriority.rateChoices + [rate]).sorted()
    }
}
