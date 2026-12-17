import CryptoKit
import Foundation
import SoleilCore
import Observation

/// One SSH host's shared login (`SSHControlMaster`): terminals, tunnels, monitors and files ride on it,
/// so the user logs in once. Key and agent logins never ask. With 密码登录 the password comes from the
/// Keychain (after Touch ID when that is on) or the password sheet, and reaches ssh only through askpass.
@Observable
@MainActor
final class SSHHostConnection {
    enum State: Equatable {
        case idle
        case connecting
        case ready
        case needsPassword(message: String?)
        case failed(title: String, detail: String)
    }

    let alias: String
    private(set) var state: State = .idle
    /// When the login last became ready, for the one-time check animation.
    private(set) var readySince: Date?
    /// Users of the login (terminals, tunnels, monitors); it stops 2 minutes after the last one leaves.
    private(set) var users = 0
    private weak var model: SSHToolModel?
    private var master: SSHControlMaster?
    private var opening: Task<String, Error>?
    private var idleStop: Task<Void, Never>?

    init(alias: String, model: SSHToolModel) {
        self.alias = alias
        self.model = model
    }

    var isReady: Bool { master?.isRunning == true }
    var controlPath: String? { master?.isRunning == true ? master?.controlPath : nil }

    /// A stable id for the Touch ID gate and notifications.
    var gateID: UUID { Self.stableID("ssh-host:" + alias) }

    static func stableID(_ text: String) -> UUID {
        let digest = Array(SHA256.hash(data: Data(text.utf8)))
        return UUID(uuid: (digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
                           digest[8], digest[9], digest[10], digest[11], digest[12], digest[13], digest[14], digest[15]))
    }

    // MARK: Users

    func retain() {
        users += 1
        idleStop?.cancel()
        idleStop = nil
    }

    func release() {
        users = max(0, users - 1)
        if users == 0 { scheduleIdleStop() }
    }

    private func scheduleIdleStop() {
        idleStop?.cancel()
        idleStop = Task { [weak self] in
            try? await Task.sleep(for: .seconds(120))
            guard let self, !Task.isCancelled, self.users == 0 else { return }
            self.stop()
        }
    }

    func stop() {
        opening?.cancel()
        master?.stop()
        master = nil
        if state == .ready || state == .connecting { state = .idle }
    }

    // MARK: Login

    /// The control socket, logging in first when needed. `interactive` false never asks for a password.
    func controlSocket(interactive: Bool = true) async throws -> String {
        if let path = controlPath { return path }
        if let opening { return try await opening.value }
        let task = Task { () throws -> String in try await self.open(interactive: interactive) }
        opening = task
        defer { opening = nil }
        let path = try await task.value
        if users == 0 { scheduleIdleStop() }
        return path
    }

    struct LoginError: LocalizedError {
        var title: String
        var detail: String
        var errorDescription: String? { detail.isEmpty ? title : "\(title)：\(detail)" }
    }

    private func open(interactive: Bool) async throws -> String {
        guard let model, let record = model.record(alias) else {
            throw LoginError(title: "找不到主机", detail: "~/.ssh/config 里没有 \(alias)。")
        }
        let meta = model.meta(alias)
        var password: String?
        var typed = false
        if meta.passwordLogin {
            if let saved = await savedPassword(record, unattended: !interactive) {
                password = saved
            } else if interactive, let entered = await askPassword(message: nil) {
                password = entered
                typed = true
            } else {
                state = .needsPassword(message: nil)
                throw LoginError(title: "需要密码", detail: "\(alias) 使用密码登录。")
            }
        }
        while true {
            state = .connecting
            do {
                let opened = try await SSHControlMaster.open(options: record.tunnelOptions(password: password != nil),
                                                             password: password, timeout: .seconds(30))
                master = opened
                opened.onExit { [weak self, weak opened] _ in
                    Task { @MainActor in
                        guard let self, let opened, self.master === opened else { return }
                        self.master = nil
                        if self.state == .ready { self.state = .idle }
                        self.model?.loginEnded(self.alias)
                    }
                }
                readySince = Date()
                state = .ready
                if typed, let password, model.rememberPassword { model.savePassword(password, for: record) }
                if model.keySetupAfterLogin.remove(alias) != nil { model.setUpKeyLoginAfterPasswordLogin(alias) }
                return opened.controlPath
            } catch {
                switch error {
                case .failed(let failure) where failure.passwordRejected:
                    if password != nil, !typed { model.removePassword(alias) }
                    let message = password == nil
                        ? "密钥和 ssh-agent 都没能登录 \(alias)。输入密码登录，或先配置免密登录。"
                        : "\(alias) 没有接受这个密码，请重新输入。"
                    guard interactive, let entered = await askPassword(message: message) else {
                        state = .failed(title: failure.title, detail: failure.detail)
                        throw LoginError(title: failure.title, detail: failure.detail)
                    }
                    password = entered
                    typed = true
                case .failed(let failure):
                    state = .failed(title: failure.title, detail: failure.detail)
                    throw LoginError(title: failure.title, detail: failure.detail)
                case .timedOut:
                    state = .failed(title: "连接超时", detail: "30 秒内没有连上 \(record.summary)。")
                    throw LoginError(title: "连接超时", detail: "30 秒内没有连上 \(record.summary)。")
                case .setupFailed(let reason):
                    state = .failed(title: "无法准备 SSH 登录", detail: reason)
                    throw LoginError(title: "无法准备 SSH 登录", detail: reason)
                case .cancelled:
                    state = .idle
                    throw CancellationError()
                }
            }
        }
    }

    private func savedPassword(_ record: SSHHostRecord, unattended: Bool) async -> String? {
        guard let model, model.hasSavedPassword(record) else { return nil }
        guard await SavedPasswordUnlock.allowsRead(gateID, device: alias, unattended: unattended) else { return nil }
        let store = model.secretStore
        let account = SSHHostCommand.secretAccount(alias: alias)
        let binding = SSHHostCommand.secretBinding(record)
        return await StartupSavedPasswords.readOnWorker {
            guard let saved = try? store.read(account: account, intent: unattended ? .unattended : .userInitiated),
                  saved.binding == binding, !saved.password.isEmpty else { return nil }
            return saved.password
        }
    }

    /// Asks for the password in a dialog; nil when cancelled.
    private func askPassword(message: String?) async -> String? {
        state = .needsPassword(message: message)
        // While 配置免密登录 itself is logging in, the dialog does not offer it again.
        let offersKeySetup = model?.keySetups[alias]?.isRunning != true
        guard let answer = SSHPasswordPrompt.ask(alias: alias, message: message, offersKeySetup: offersKeySetup) else {
            state = .idle
            model?.keySetupAfterLogin.remove(alias)
            return nil
        }
        model?.rememberPassword = answer.remember
        if answer.setUpKey { model?.keySetupAfterLogin.insert(alias) } else { model?.keySetupAfterLogin.remove(alias) }
        return answer.password
    }

    /// The saved password, for the terminal's sudo answer (never shown, never logged).
    func passwordForSudo() async -> String? {
        guard let model, let record = model.record(alias) else { return nil }
        return await savedPassword(record, unattended: false)
    }

    // MARK: Commands

    func run(_ script: RemoteScript, input: Data? = nil, timeout: Duration = .seconds(20),
             outputLimit: Int = RemoteCommandRunner.defaultOutputLimit, interactive: Bool = true) async throws -> RemoteCommandOutput {
        let socket = try await controlSocket(interactive: interactive)
        do {
            return try await RemoteCommandRunner.run(script, overControlSocket: socket, host: alias, input: input,
                                                     timeout: timeout, outputLimit: outputLimit)
        } catch {
            if case .connectionFailed = error, controlPath == nil {
                let again = try await controlSocket(interactive: interactive)
                return try await RemoteCommandRunner.run(script, overControlSocket: again, host: alias, input: input,
                                                         timeout: timeout, outputLimit: outputLimit)
            }
            throw error
        }
    }
}
