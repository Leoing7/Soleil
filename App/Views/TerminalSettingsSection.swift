import AppKit
import SoleilCore
import SwiftUI

/// Which terminal "在终端中打开 SSH" uses.
struct TerminalSettingsSection: View {
    @AppStorage(SSHTerminalLauncher.appKey) private var app = SSHTerminal.App.terminal.rawValue
    @AppStorage(SSHTerminalLauncher.customPathKey) private var customPath = ""

    var body: some View {
        Section {
            Picker("终端应用", selection: $app) {
                ForEach(SSHTerminal.App.allCases, id: \.rawValue) { choice in
                    Text(label(for: choice)).tag(choice.rawValue)
                }
            }
            .help("选择打开 SSH 时使用的终端")
            if app == SSHTerminal.App.custom.rawValue {
                HStack {
                    Text(customPath.isEmpty ? "未选择" : FileManager.default.displayName(atPath: customPath))
                        .foregroundStyle(customPath.isEmpty ? SoleilTheme.secondaryText : .primary)
                    Spacer()
                    Button("选择…", action: chooseCustom)
                }
            }
        } header: {
            Text("终端")
        }
    }

    private func label(for choice: SSHTerminal.App) -> String {
        guard choice != .custom, SSHTerminalLauncher.applicationURL(for: choice) == nil else { return choice.title }
        return choice.title + "（未安装）"
    }

    private func chooseCustom() {
        let panel = NSOpenPanel()
        panel.directoryURL = URL(fileURLWithPath: "/Applications")
        panel.allowedContentTypes = [.application]
        panel.prompt = "选择"
        if panel.runModal() == .OK, let url = panel.url { customPath = url.path }
    }
}
