import SoleilCore
import SwiftUI

/// The device's RemoteApp list in the editor ("远程程序"). Each program opens as its own Mac
/// window from the device menu's "打开远程程序".
struct RemoteAppsEditorSection: View {
    @Binding var profile: ConnectionProfile
    var canScan = true
    /// Saves and opens "扫描 Windows 上的程序" (`RemoteAppScans`); nil hides the button.
    var scan: (() -> Void)?
    @State private var expanded: UUID?

    var body: some View {
        Section {
            if profile.remoteApps.isEmpty {
                Text("没有远程程序")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            if let scan {
                HStack {
                    Spacer()
                    Button("保存并扫描 Windows 上的程序…", action: scan)
                        .disabled(!canScan)
                }
            }
            ForEach($profile.remoteApps) { $app in
                DisclosureGroup(isExpanded: Binding(get: { expanded == app.id },
                                                    set: { expanded = $0 ? app.id : nil })) {
                    TextField("名称", text: $app.name, prompt: Text("菜单里显示的名字"))
                    TextField("程序路径", text: $app.program, prompt: Text(#"C:\Windows\System32\notepad.exe"#))
                        .font(SoleilTheme.monospaced)
                    TextField("参数", text: $app.arguments, prompt: Text("可留空"))
                        .font(SoleilTheme.monospaced)
                    TextField("起始文件夹", text: $app.workingDirectory, prompt: Text("可留空"))
                        .font(SoleilTheme.monospaced)
                    // Learned when the program opened its window under another process.
                    if !app.windowAppIDs.isEmpty {
                        LabeledContent("也算它的窗口") {
                            HStack(spacing: 8) {
                                Text(app.windowAppIDs.joined(separator: "、"))
                                    .font(SoleilTheme.monospaced)
                                    .foregroundStyle(SoleilTheme.secondaryText)
                                    .lineLimit(2)
                                    .truncationMode(.middle)
                                    .textSelection(.enabled)
                                Button("清除") { app.windowAppIDs = [] }
                                    .controlSize(.small)
                            }
                        }
                        .help("修改程序路径后可清除已匹配的窗口")
                    }
                    HStack {
                        Spacer()
                        Button("删除这个程序", role: .destructive) {
                            profile.remoteApps.removeAll { $0.id == app.id }
                        }
                    }
                } label: {
                    HStack {
                        if app.icon != nil { RemoteAppIcon(data: app.icon, size: 16) }
                        Text(app.displayName.isEmpty ? "新程序" : app.displayName)
                        if let problem = Self.problem(app) {
                            Text(problem)
                                .font(.caption)
                                .foregroundStyle(.orange)
                        }
                    }
                }
            }
            Button("手动添加程序") {
                let app = RemoteApp(name: "", program: "")
                profile.remoteApps.append(app)
                expanded = app.id
            }
        } header: {
            Text("远程程序（Windows）")
        }
    }

    static func problem(_ app: RemoteApp) -> String? {
        do throws(RemoteAppError) {
            try app.validate()
            return nil
        } catch {
            return error.message
        }
    }
}
