import SoleilCore
import ServiceManagement
import SwiftUI

/// What closing the device window does.
enum CloseWindowAction: String, CaseIterable {
    /// Sessions, transfers and the menu bar item go on (the old behavior).
    case keepRunning
    /// Quits when no session runs and nothing transfers; otherwise it keeps running.
    case quitWhenIdle

    var title: String {
        switch self {
        case .keepRunning: "继续在后台运行"
        case .quitWhenIdle: "没有会话和传输时退出"
        }
    }

    static var current: Self {
        UserDefaults.standard.string(forKey: AppSettingsKey.closeWindowAction).flatMap(Self.init(rawValue:)) ?? .keepRunning
    }
}

/// Rows of 设置 › 通用: closing the window and opening at login (`SMAppService.mainApp`).
struct AppLifecycleSettingsRows: View {
    @AppStorage(AppSettingsKey.closeWindowAction) private var closeAction: CloseWindowAction = .keepRunning
    @State private var loginStatus = SMAppService.mainApp.status
    @State private var loginError: String?

    var body: some View {
        Picker("关闭设备窗口后", selection: $closeAction) {
            ForEach(CloseWindowAction.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        Toggle("登录时打开 Soleil", isOn: Binding(get: { loginStatus == .enabled || loginStatus == .requiresApproval },
                                              set: setOpensAtLogin))
        if loginStatus == .requiresApproval {
            HStack {
                Text("需要在系统设置的“登录项”里允许 Soleil。")
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.warning)
                Spacer()
                Button("打开系统设置") { SMAppService.openSystemSettingsLoginItems() }
                    .controlSize(.small)
            }
        }
        if let loginError {
            Text(loginError)
                .font(.caption)
                .foregroundStyle(SoleilTheme.danger)
        }
    }

    private func setOpensAtLogin(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            loginError = nil
        } catch {
            loginError = "无法更改登录项：\(error.localizedDescription)"
        }
        loginStatus = SMAppService.mainApp.status
    }
}
