import SoleilCore
import SwiftUI

/// "打开远程程序 ›" in a device menu: the saved programs, then "管理远程程序…".
struct RemoteAppMenu: View {
    let id: UUID
    let actions: DeviceActions

    var body: some View {
        if let apps = actions.remoteApps(id) {
            Menu {
                // Once one program has a scanned icon, the others get a placeholder so titles line up.
                let anyIcon = apps.contains { $0.icon != nil }
                ForEach(apps) { app in
                    let title = app.displayName.isEmpty ? "未命名程序" : app.displayName
                    Button { actions.openRemoteApp(id, app) } label: {
                        // macOS menus drop a Label's icon unless asked for both.
                        if let icon = app.menuIcon {
                            Label { Text(title) } icon: { Image(nsImage: icon) }
                                .labelStyle(.titleAndIcon)
                        } else if anyIcon {
                            Label(title, systemImage: "app.dashed")
                                .labelStyle(.titleAndIcon)
                        } else {
                            Text(title)
                        }
                    }
                }
                if !apps.isEmpty { Divider() }
                Button("扫描 Windows 上的程序…") { actions.scanRemoteApps(id) }
                Button(apps.isEmpty ? "手动添加远程程序…" : "管理远程程序…") { actions.manageRemoteApps(id) }
            } label: {
                MenuLabel("打开远程程序", "square.grid.2x2")
            }
        }
    }
}
