import SoleilCore
import SwiftUI

struct SessionQualityChoices: View {
    let selection: QualityPreset
    let choose: (QualityPreset) -> Void

    /// An inline picker: menus show its current choice with the system checkmark.
    /// (Labels with a "checkmark" image rendered without the image in the HUD's menu.)
    var body: some View {
        Picker("画质", selection: Binding(get: { selection }, set: choose)) {
            ForEach(QualityPreset.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        .pickerStyle(.inline)
        .labelsHidden()
    }
}

struct SessionQualityMenu: View {
    let coordinator: SessionCoordinator
    let profileID: UUID

    var body: some View {
        Menu("画质") {
            SessionQualityChoices(selection: coordinator.selectedQualityPreset(for: profileID)) {
                coordinator.setQualityPreset($0, for: profileID)
            }
            if let notice = coordinator.powerQualityReconnectNotice(for: profileID) {
                Divider()
                Button(notice) { coordinator.reconnectForPowerQuality(profileID) }
            }
        }
        .disabled(!coordinator.canChangeQuality(for: profileID))
    }
}

struct SessionPowerQualityNotice: View {
    let coordinator: SessionCoordinator
    let profileID: UUID

    var body: some View {
        if let notice = coordinator.powerQualityReconnectNotice(for: profileID) {
            HStack(alignment: .firstTextBaseline, spacing: SoleilTheme.monitorCompactSpacing) {
                Text(notice)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Button("重新连接") { coordinator.reconnectForPowerQuality(profileID) }
                    .controlSize(.small)
            }
        }
    }
}
