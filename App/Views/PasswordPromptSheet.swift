import SoleilCore
import SwiftUI

/// Asks for the remote desktop's or the SSH tunnel's password when none is
/// saved. The value lives only in this view's state and the launch call; with
/// "remember" checked, the coordinator puts it in the Keychain once that login succeeds.
struct PasswordPromptSheet: View {
    let profile: ConnectionProfile?
    let request: PasswordRequest
    let onSubmit: (_ password: String, _ remember: Bool) -> Void
    let onCancel: () -> Void

    @State private var password = ""
    @State private var remember: Bool
    @FocusState private var isFocused: Bool

    init(profile: ConnectionProfile?, request: PasswordRequest,
         onSubmit: @escaping (_ password: String, _ remember: Bool) -> Void, onCancel: @escaping () -> Void) {
        self.profile = profile
        self.request = request
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        _remember = State(initialValue: request.remember)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                MachineAvatar(device: profile ?? ConnectionProfile())
                VStack(alignment: .leading, spacing: 2) {
                    Text(isSSH ? "登录“\(profile?.name ?? "")”的 SSH 服务器" : "连接到“\(profile?.name ?? "")”")
                        .font(.headline)
                    Text(isSSH ? (profile?.tunnel.summary ?? "")
                               : "\(profile?.username ?? "") @ \(profile?.endpoint ?? "")")
                        .font(.subheadline)
                        .foregroundStyle(SoleilTheme.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            if let message = request.message {
                Label(message, systemImage: "exclamationmark.triangle")
                    .font(.callout)
                    .foregroundStyle(SoleilTheme.warning)
            }
            if request.certificateOverride == .prompt {
                Label("连接时将显示服务器证书供核对", systemImage: "lock.shield")
                    .font(.callout)
                    .foregroundStyle(SoleilTheme.secondaryText)
            }

            SecureField(isSSH ? "SSH 密码" : "密码", text: $password)
                .textFieldStyle(.roundedBorder)
                .focused($isFocused)
                .onSubmit(submit)

            if request.mayRemember {
                Toggle(isSSH ? "在钥匙串中记住 SSH 密码" : "在钥匙串中记住密码", isOn: $remember)
                    .toggleStyle(.checkbox)
                    
            }

            HStack {
                Spacer()
                Button("取消", role: .cancel, action: onCancel)
                    .keyboardShortcut(.cancelAction)
                Button(isSSH ? "继续" : "连接", action: submit)
                    .keyboardShortcut(.defaultAction)
                    .disabled(password.isEmpty || profile == nil)
            }
        }
        .padding(20)
        .frame(width: SoleilTheme.passwordSheetWidth)
        .onAppear { isFocused = true }
        .onDisappear { password = "" }
    }

    private var isSSH: Bool { request.kind == .ssh }

    private func submit() {
        guard !password.isEmpty, profile != nil else { return }
        let value = password
        password = ""
        onSubmit(value, remember)
    }
}

#if DEBUG
#Preview {
    PasswordPromptSheet(profile: PreviewData.profiles[0],
                        request: PasswordRequest(profileID: PreviewData.profiles[0].id, certificateOverride: nil,
                                                 message: "上次使用的密码未通过验证，请重新输入。"),
                        onSubmit: { _, _ in }, onCancel: {})
}
#endif
