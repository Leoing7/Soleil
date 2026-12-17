import AppKit
import SoleilCore
import SwiftUI

struct SystemShortcutPermissionSection: View {
    let engineSource: EngineSource
    @State private var permission: SystemShortcutPermission?
    @State private var refresh = 0

    var body: some View {
        Section {
            LabeledContent("SoleilSession 辅助功能") {
                Text(status)
            }
            if engineSource == .bundled && permission != .authorized {
                Button("打开系统设置", action: openSettings)
                    .help("到“辅助功能”中授权 Soleil")
            }
        } header: {
            Text("系统快捷键")
        }
        .task(id: Request(engine: engineSource, refresh: refresh)) {
            permission = nil
            guard engineSource == .bundled else { return }
            let permission = await SystemShortcutPermission.check(
                bundledExecutable: AppSettings.engineLocator().bundledExecutableURL)
            if !Task.isCancelled { self.permission = permission }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            refresh += 1
        }
    }

    private struct Request: Equatable {
        let engine: EngineSource
        let refresh: Int
    }

    private var status: String {
        guard engineSource == .bundled else { return "仅内置引擎支持" }
        return switch permission {
        case .authorized: "已授权"
        case .notAuthorized: "未授权"
        case .unavailable: "无法确认"
        case nil: "正在检查…"
        }
    }

    private func openSettings() {
        let accessibility = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!
        if !NSWorkspace.shared.open(accessibility) {
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy")!)
        }
    }
}
