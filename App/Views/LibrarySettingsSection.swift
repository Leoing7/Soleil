import AppKit
import SoleilCore
import SwiftUI

/// ICloud Drive sync, backups and `.rdp` files.
struct LibrarySettingsSection: View {
    let sync: ConnectionSync
    let files: LibraryFiles
    @AppStorage(ConnectionSync.enabledKey) private var isEnabled = false
    @State private var defaultApp = LibraryFiles.defaultRDPApplication

    var body: some View {
        Section {
            Toggle("把设备配置保存在 iCloud 云盘", isOn: Binding(get: { isEnabled }, set: change))
                .help("通过 iCloud 云盘同步设备配置")
            if isEnabled {
                LabeledContent("状态") {
                    if let error = sync.error {
                        Text(error).foregroundStyle(SoleilTheme.warning)
                    } else if sync.isSyncing {
                        Text("正在同步…")
                    } else if let date = sync.lastSynced {
                        Text("已同步 \(date.formatted(date: .omitted, time: .shortened))")
                    } else {
                        Text("等待 iCloud 云盘")
                    }
                }
            }
            HStack {
                Button("备份全部设备…", action: files.exportBackup)
                Button("从备份导入…", action: files.importBackup)
                Button("导入 .rdp 文件…", action: files.chooseRDPFiles)
            }
            LabeledContent("RDP 默认打开方式", value: defaultAppName)
                
        } header: {
            Text("设备列表")
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            defaultApp = LibraryFiles.defaultRDPApplication
        }
    }

    private var defaultAppName: String {
        guard let defaultApp else { return "没有默认打开方式" }
        return FileManager.default.displayName(atPath: defaultApp.path).replacingOccurrences(of: ".app", with: "")
    }

    private func change(_ newValue: Bool) {
        isEnabled = newValue
        if newValue {
            sync.start()
            if !sync.isActive { isEnabled = false }
        } else {
            sync.stop()
        }
    }
}

/// "文件" menu entries for backups and `.rdp` files.
struct LibraryFileCommands: View {
    let files: LibraryFiles

    var body: some View {
        Divider()
        Button("导入 .rdp 文件…", action: files.chooseRDPFiles)
        Button("备份全部设备…", action: files.exportBackup)
        Button("从备份导入…", action: files.importBackup)
    }
}
