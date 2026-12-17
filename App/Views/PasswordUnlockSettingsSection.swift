import SoleilCore
import SwiftUI

/// "使用已保存的密码前先验证身份".
struct PasswordUnlockSettingsSection: View {
    @AppStorage(SavedPasswordUnlock.enabledKey) private var isEnabled = false
    @AppStorage(SavedPasswordUnlock.graceKey) private var grace = SavedPasswordUnlock.defaultGrace.rawValue
    @State private var isVerifying = false

    var body: some View {
        Section {
            Toggle("使用已保存的密码前先验证身份", isOn: Binding(get: { isEnabled }, set: change))
                .help("Touch ID 或 Mac 登录密码")
                .disabled(isVerifying)
            Picker("验证一次后", selection: $grace) {
                ForEach(PasswordUnlockGrace.allCases) { Text($0.title).tag($0.rawValue) }
            }
            .disabled(!isEnabled)
            .onChange(of: grace) { SavedPasswordUnlock.shared.lock() }
        } header: {
            Text("使用前验证")
        }
    }

    /// Turning it off asks first, so someone at an unlocked Mac cannot just switch it off.
    private func change(_ newValue: Bool) {
        SavedPasswordUnlock.shared.lock()
        guard !newValue, isEnabled else {
            isEnabled = newValue
            return
        }
        isVerifying = true
        Task {
            let allowed = await DeviceOwnerGate().verify(reason: "关闭“使用已保存的密码前先验证身份”")
            isVerifying = false
            if allowed { isEnabled = false }
        }
    }
}
