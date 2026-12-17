import SwiftUI

struct SessionTextSheet: View {
    let onSend: (String) -> Void
    let onCancel: () -> Void

    @State private var text = ""
    @State private var treatAsPassword = false

    private var canSend: Bool { !text.isEmpty && text.unicodeScalars.count <= 4096 && !text.utf8.contains(0) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("向远程会话发送文本")
                .font(.headline)
            if treatAsPassword {
                SecureField("发送内容", text: $text)
                    .onSubmit(send)
            } else {
                TextEditor(text: $text)
                    .frame(minHeight: 100)
                    .accessibilityLabel("发送内容")
            }
            Toggle("作为密码处理", isOn: $treatAsPassword)
            HStack {
                Text("\(text.unicodeScalars.count) / 4096")
                    .foregroundStyle(SoleilTheme.secondaryText)
                Spacer()
                Button("取消", role: .cancel, action: onCancel)
                    .keyboardShortcut(.cancelAction)
                Button("发送", action: send)
                    .disabled(!canSend)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: SoleilTheme.errorSheetWidth)
        .onDisappear { text = "" }
    }

    private func send() {
        guard canSend else { return }
        let value = text
        text = ""
        onSend(value)
    }
}
