import AppKit
import SoleilCore
import SwiftUI

/// "设置免密登录…" on the SSH page, for password and automatic login. Works on the saved
/// SSH settings, so a changed draft has to be saved first.
struct SSHKeySetupButton: View {
    @Binding var draft: ConnectionProfile
    let isNew: Bool
    /// Deletes the saved SSH password; nil when none is saved.
    let forgetSavedPassword: (() -> Void)?

    @Environment(RemoteHosts.self) private var remoteHosts: RemoteHosts?
    @State private var isPresented = false

    var body: some View {
        // Stays while the sheet is up: a passed check switches the draft to key login.
        if let remoteHosts, draft.tunnel.authentication != .key || isPresented {
            LabeledContent {
                Button("设置免密登录…") { isPresented = true }
                    .disabled(blocker(remoteHosts) != nil)
            } label: {
                Text("免密登录")
                Text(blocker(remoteHosts) ?? "用没有口令的私钥登录，不再需要密码。")
            }
            .sheet(isPresented: $isPresented) {
                SSHKeySetupSheet(draft: $draft, model: remoteHosts.model(for: draft.id),
                                 forgetSavedPassword: forgetSavedPassword)
            }
        }
    }

    private func blocker(_ hosts: RemoteHosts) -> String? {
        if isNew { return "先添加这个连接，再设置免密登录。" }
        guard draft.tunnel.isConfigured else { return "先填写 SSH 服务器。" }
        guard let saved = hosts.savedProfile(draft.id), Self.sameServer(saved.tunnel, draft.tunnel) else {
            return "SSH 设置有改动，先保存连接再设置免密登录。"
        }
        return nil
    }

    /// Whether the draft logs in to the same server the same way as the saved device.
    static func sameServer(_ saved: SSHTunnelOptions, _ draft: SSHTunnelOptions) -> Bool {
        func trimmed(_ options: SSHTunnelOptions) -> SSHTunnelOptions {
            var copy = options
            copy.enabled = false
            copy.host = copy.host.trimmingCharacters(in: .whitespaces)
            copy.username = copy.username.trimmingCharacters(in: .whitespaces)
            copy.jumpHosts = copy.jumpHosts.trimmingCharacters(in: .whitespaces)
            copy.identityFile = copy.identityFile.trimmingCharacters(in: .whitespaces)
            return copy
        }
        return trimmed(saved) == trimmed(draft)
    }
}

struct SSHKeySetupSheet: View {
    @Binding var draft: ConnectionProfile
    @Bindable var model: RemoteHostModel
    let forgetSavedPassword: (() -> Void)?

    @Environment(\.dismiss) private var dismiss
    @State private var plannedKey: SSHKeySetup.Key?
    @State private var isPlanning = true
    @State private var key: SSHKeySetup.Key?
    @State private var keyError: String?
    @State private var hasStarted = false
    @State private var verification: Verification = .idle
    @State private var passwordDecision: PasswordDecision = .pending
    @State private var copied = false

    enum Verification: Equatable {
        case idle, running, passed
        case failed(String)
    }

    enum PasswordDecision {
        case pending, deleted, kept
    }

    private var server: String { draft.tunnel.summary }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("设置免密登录").font(.title3.bold())
            content
            Spacer(minLength: 0)
            HStack {
                Spacer()
                if verification == .passed {
                    Button("完成") { dismiss() }
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("取消", role: .cancel) { dismiss() }
                        .keyboardShortcut(.cancelAction)
                    if !hasStarted {
                        Button("开始", action: start)
                            .keyboardShortcut(.defaultAction)
                            .disabled(isPlanning)
                    }
                }
            }
        }
        .padding(20)
        .frame(width: 520)
        .frame(minHeight: 300)
        .task {
            plannedKey = await SSHKeySetup.existingKey()
            isPlanning = false
        }
        .onChange(of: model.keyInstall) { _, state in
            if case .installed = state { verify() }
        }
        .onDisappear { model.resetKeyInstall() }
    }

    @ViewBuilder
    private var content: some View {
        if !hasStarted {
            plan
        } else if case let .needsPassword(message) = model.login, !model.keyInstall.isWindowsManual,
                  verification == .idle {
            SSHLoginForm(summary: server, message: message,
                         remember: model.passwordIsOneTime ? nil : $model.rememberPassword,
                         onSubmit: model.submitPassword)
                .frame(maxWidth: .infinity)
        } else {
            progress
        }
    }

    private var plan: some View {
        VStack(alignment: .leading, spacing: 10) {
            if isPlanning {
                ProgressView().controlSize(.small)
            } else if let plannedKey {
                step("1", "使用已有的私钥 \(abbreviated(plannedKey.path))", detail: plannedKey.fingerprint)
            } else {
                step("1", "新建 SSH 密钥", detail: nil)
            }
            step("2", "将公钥添加到 \(server)", detail: nil)
            step("3", "只用这把私钥试登录一次", detail: "通过后认证方式改为“私钥”，保存后生效。")
            if draft.tunnel.hasJumpHosts {
                Label("仅设置目标服务器", systemImage: "info.circle")
            }
        }
    }

    @ViewBuilder
    private var progress: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let keyError {
                failure("没有准备好私钥", keyError)
            } else if let key {
                step("1", key.wasCreated ? "已新建 \(abbreviated(key.path))" : "使用 \(abbreviated(key.path))",
                     detail: key.fingerprint, done: true)
                installRow(key)
                verificationRow
                if verification == .passed { passwordRow }
            } else {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在准备私钥…")
                }
            }
        }
    }

    @ViewBuilder
    private func installRow(_ key: SSHKeySetup.Key) -> some View {
        switch model.keyInstall {
        case .idle, .running:
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(model.login == .connecting ? "正在登录 \(server)…" : "正在把公钥加到 \(server)…")
            }
        case .installed(let alreadyPresent):
            step("2", alreadyPresent ? "服务器上已经有这把公钥" : "已把公钥加到 \(server)", done: true)
        case .windows(let reason):
            VStack(alignment: .leading, spacing: 6) {
                Label(reason, systemImage: "exclamationmark.triangle").foregroundStyle(SoleilTheme.warning)
                Text("可以在 Windows 上手动加上公钥：").bold()
                ForEach(SSHKeySetup.windowsSteps(user: draft.tunnel.serverUsername), id: \.self) { line in
                    Text("• " + line).font(.callout)
                }
                Text(key.publicKey)
                    .font(SoleilTheme.monospaced)
                    .textSelection(.enabled)
                    .lineLimit(3)
                    .truncationMode(.middle)
                HStack {
                    Button(copied ? "已拷贝" : "拷贝公钥") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(key.publicKey, forType: .string)
                        copied = true
                    }
                    Button("验证", action: verify)
                        .disabled(verification == .running || verification == .passed)
                }
            }
        case .failed(let detail):
            failure("没有装上公钥", detail)
            Button("再试一次") { model.perform(.installKey(key.publicKey)) }
        }
    }

    @ViewBuilder
    private var verificationRow: some View {
        switch verification {
        case .idle:
            EmptyView()
        case .running:
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("正在只用这把私钥登录…")
            }
        case .passed:
            step("3", "私钥登录成功，已改为私钥登录", detail: "点编辑器的“保存”后生效。", done: true)
        case .failed(let detail):
            failure("私钥登录没有通过", detail)
            Button("再验证一次", action: verify)
        }
    }

    @ViewBuilder
    private var passwordRow: some View {
        if let forgetSavedPassword {
            switch passwordDecision {
            case .pending:
                HStack {
                    Text("钥匙串里仍保存着这台服务器的 SSH 密码")
                        .font(.callout)
                    Spacer()
                    Button("保留") { passwordDecision = .kept }
                    Button("删除") {
                        forgetSavedPassword()
                        passwordDecision = .deleted
                    }
                }
            case .deleted:
                Label("已删除保存的 SSH 密码", systemImage: "checkmark.circle")
                    .font(.callout)
                    .foregroundStyle(SoleilTheme.secondaryText)
            case .kept:
                EmptyView()
            }
        }
    }

    private func step(_ number: String, _ title: String, detail: String? = nil, done: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: done ? "checkmark.circle.fill" : "\(number).circle")
                .foregroundStyle(done ? Color.green : SoleilTheme.secondaryText)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.secondaryText)
                        .textSelection(.enabled)
                }
            }
        }
    }

    private func failure(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Label(title, systemImage: "exclamationmark.triangle").foregroundStyle(SoleilTheme.warning)
            Text(detail)
                .font(.caption)
                .foregroundStyle(SoleilTheme.secondaryText)
                .textSelection(.enabled)
        }
    }

    private func abbreviated(_ path: String) -> String {
        NSString(string: path).abbreviatingWithTildeInPath
    }

    private func start() {
        hasStarted = true
        Task {
            do throws(SSHKeySetup.SetupError) {
                let chosen = try await SSHKeySetup.chooseKey()
                key = chosen
                model.perform(.installKey(chosen.publicKey))
            } catch {
                keyError = error.message
            }
        }
    }

    private func verify() {
        guard let key, verification != .running else { return }
        verification = .running
        let options = draft.tunnel
        Task {
            let arguments = SSHKeySetup.verifyArguments(for: options, keyPath: key.path)
            do throws(RemoteCommandError) {
                let output = try await RemoteCommandRunner.run(arguments: arguments, timeout: .seconds(25))
                if output.succeeded {
                    draft.tunnel = SSHKeySetup.applying(key, to: draft.tunnel)
                    verification = .passed
                } else {
                    verification = .failed(output.stderr.last { !$0.isEmpty } ?? "退出码 \(output.status)")
                }
            } catch {
                if case .connectionFailed(let stderr) = error {
                    let failure = SSHTunnelFailure.describe(stderr: stderr, exitStatus: 255, server: options.summary)
                    verification = .failed(failure.detail)
                } else {
                    verification = .failed(error.message)
                }
            }
        }
    }
}
