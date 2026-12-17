import SoleilCore
import SwiftUI

/// Whether other apps and web pages may control Soleil through `soleil://` links.
struct LinkSettingsSection: View {
    @AppStorage(DeviceLinks.permissionKey) private var permission = DeviceLinks.Permission.ask.rawValue

    var body: some View {
        Section {
            Picker("允许设备链接", selection: $permission) {
                ForEach(DeviceLinks.Permission.allCases, id: \.rawValue) { Text($0.title).tag($0.rawValue) }
            }
            .help("允许链接控制已保存的设备")
        } header: {
            Text("链接与快捷指令")
        }
    }
}
