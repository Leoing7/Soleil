import AppKit
import Foundation
import SoleilCore
import Observation
import SwiftTerm

/// One terminal: `/usr/bin/ssh -tt` to a Host alias in a SwiftTerm view, riding on the host's shared login.
@Observable
@MainActor
final class SSHTerminalPane: NSObject, Identifiable, LocalProcessTerminalViewDelegate {
    enum State: Equatable {
        case starting
        case running
        /// Waiting to reconnect (tmux), with the attempt number.
        case reconnecting(Int)
        case ended(code: Int32?)
        case failed(String)
    }

    let id = UUID()
    let alias: String
    private(set) var title: String
    private(set) var state: State = .starting
    /// Upload progress or result shown over the terminal.
    var banner: String?
    @ObservationIgnored let view: SoleilTerminalView
    @ObservationIgnored private weak var tool: SSHToolModel?
    @ObservationIgnored private var retained = false
    @ObservationIgnored private var sawOutput = false
    @ObservationIgnored private var sentStartup = false
    @ObservationIgnored private var answeredPrompt: String?
    @ObservationIgnored private var reconnect: Task<Void, Never>?
    @ObservationIgnored private var closed = false
    @ObservationIgnored private var promptCheck: Task<Void, Never>?
    /// Called when the pane should go away (clean exit).
    @ObservationIgnored var onClose: ((SSHTerminalPane) -> Void)?
    @ObservationIgnored var onFocus: ((SSHTerminalPane) -> Void)?
    /// Opens a remote path in the file window.
    @ObservationIgnored var openRemotePath: ((String, String) -> Void)?

    /// A command run instead of the login shell (a shell in a container); no tmux or startup commands.
    @ObservationIgnored let command: String?

    init(alias: String, tool: SSHToolModel, command: String? = nil, title: String? = nil) {
        self.alias = alias
        self.title = title ?? alias
        self.command = command
        self.tool = tool
        view = SoleilTerminalView(frame: NSRect(x: 0, y: 0, width: 800, height: 500))
        super.init()
        view.pane = self
        view.processDelegate = self
        view.font = NSFont.monospacedSystemFont(ofSize: CGFloat(TerminalAppearance.fontSize), weight: .regular)
        view.optionAsMetaKey = true
        view.setProcessOutputHandler { [weak self] in
            Task { @MainActor in self?.outputArrived() }
        }
        start()
    }

    private var meta: SSHHostMeta {
        var meta = tool?.meta(alias) ?? SSHHostMeta()
        if command != nil {
            meta.useTmux = false
            meta.startupCommands = ""
        }
        return meta
    }

    // MARK: Process

    func start() {
        guard !closed, let tool else { return }
        if !retained {
            tool.connection(alias).retain()
            retained = true
        }
        if case .reconnecting = state {} else { state = .starting }
        sawOutput = false
        answeredPrompt = nil
        Task {
            let socket: String
            do {
                socket = try await tool.connection(alias).controlSocket()
            } catch is CancellationError {
                state = .failed("已取消登录")
                return
            } catch {
                if case .reconnecting(let attempt) = state, meta.useTmux {
                    scheduleReconnect(after: attempt)
                } else {
                    state = .failed(error.localizedDescription)
                }
                return
            }
            guard !closed else { return }
            let meta = self.meta
            let remote = command ?? (meta.useTmux ? SSHHostCommand.tmuxCommand(session: meta.safeTmuxSession) : nil)
            var arguments = SSHHostCommand.terminalArguments(alias: alias, controlPath: socket, remoteCommand: remote)
            var executable = SSHTunnelCommand.executablePath
            if meta.logOutput, let log = TerminalLog.file(for: alias) {
                // script(1) keeps only what the terminal shows, never typed input.
                executable = "/usr/bin/script"
                arguments = ["-q", "-F", log.path, SSHTunnelCommand.executablePath] + arguments
            }
            view.startProcess(executable: executable, args: arguments, environment: Self.environment())
            state = .running
        }
    }

    static func environment() -> [String] {
        var values = ProcessInfo.processInfo.environment
        for key in values.keys where key.hasPrefix("SSH_ASKPASS") || key.hasPrefix("SOLEIL_") { values[key] = nil }
        values["TERM"] = "xterm-256color"
        values["COLORTERM"] = "truecolor"
        if values["LANG"] == nil { values["LANG"] = "en_US.UTF-8" }
        return values.map { "\($0.key)=\($0.value)" }
    }

    func restart() {
        reconnect?.cancel()
        start()
    }

    func close() {
        closed = true
        reconnect?.cancel()
        promptCheck?.cancel()
        view.terminate()
        if retained {
            tool?.existingConnection(alias)?.release()
            retained = false
        }
    }

    private func scheduleReconnect(after attempt: Int) {
        let delays = [1, 2, 5, 10, 20, 30, 60]
        let delay = delays[min(attempt, delays.count - 1)]
        state = .reconnecting(attempt + 1)
        reconnect?.cancel()
        reconnect = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled else { return }
            self.start()
        }
    }

    /// After sleep or a network change: reattach tmux terminals at once.
    func wake() {
        if case .reconnecting = state { restart() }
    }

    // MARK: Output

    private func outputArrived() {
        if !sawOutput {
            sawOutput = true
            if case .reconnecting = state { state = .running }
            sendStartupCommands()
        }
        guard meta.autoSudoPassword, meta.passwordLogin else { return }
        promptCheck?.cancel()
        promptCheck = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(120))
            guard let self, !Task.isCancelled else { return }
            await self.answerPasswordPrompt()
        }
    }

    private func sendStartupCommands() {
        // With tmux the commands run once per opened terminal, not on every reattach.
        guard !sentStartup else { return }
        sentStartup = true
        let lines = meta.startupLines
        guard !lines.isEmpty else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            guard let self, !self.closed else { return }
            for line in lines { self.view.send(txt: line + "\r") }
        }
    }

    private func answerPasswordPrompt() async {
        let line = view.soleilCursorLineText()
        guard TerminalPrompt.isPasswordPrompt(line) else {
            answeredPrompt = nil
            return
        }
        guard answeredPrompt != line else { return }
        answeredPrompt = line
        guard let password = await tool?.existingConnection(alias)?.passwordForSudo(), !closed else { return }
        view.send(txt: password + "\r")
    }

    // MARK: Delegate

    nonisolated func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}

    nonisolated func setTerminalTitle(source: LocalProcessTerminalView, title: String) {
        MainActor.assumeIsolated {
            let trimmed = title.trimmingCharacters(in: .whitespaces)
            self.title = trimmed.isEmpty ? alias : trimmed
        }
    }

    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

    nonisolated func processTerminated(source: TerminalView, exitCode: Int32?) {
        MainActor.assumeIsolated { self.ended(code: exitCode) }
    }

    private func ended(code: Int32?) {
        guard !closed else { return }
        if code == 0 {
            onClose?(self)
            return
        }
        if meta.useTmux, code == 255 {
            // Lost connection: the tmux session is still there.
            tool?.existingConnection(alias)?.stop()
            scheduleReconnect(after: 0)
            return
        }
        state = .ended(code: code)
    }

    // MARK: Links and drops

    func openLink(_ link: String) {
        if let url = URL(string: link), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) {
            NSWorkspace.shared.open(url)
            return
        }
        var path = link
        if let url = URL(string: link), url.scheme == "file" { path = url.path }
        // Strip a :line or :line:column suffix.
        if let range = path.range(of: #":\d+(:\d+)?$"#, options: .regularExpression) { path.removeSubrange(range) }
        if !path.hasPrefix("/") && !path.hasPrefix("~") {
            guard let base = currentDirectory() else { return }
            path = (base as NSString).appendingPathComponent(path)
        }
        openRemotePath?(alias, path)
    }

    /// The remote shell's directory from OSC 7, if it reports one.
    func currentDirectory() -> String? {
        guard let reported = view.soleilHostDirectory() else { return nil }
        if let url = URL(string: reported), url.scheme == "file" { return url.path }
        return reported.hasPrefix("/") ? reported : nil
    }

    /// Uploads dropped files into the shell's directory (tmux pane path, OSC 7, else home).
    func upload(_ urls: [URL]) {
        guard let tool else { return }
        let alias = self.alias
        let meta = self.meta
        Task {
            let connection = tool.connection(alias)
            var directory = currentDirectory() ?? "~"
            if meta.useTmux,
               let output = try? await connection.run(TerminalUpload.tmuxPathScript,
                                                      input: Data((meta.safeTmuxSession + "\n").utf8), timeout: .seconds(8)),
               output.succeeded {
                let path = output.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if path.hasPrefix("/") { directory = path }
            }
            var sent: [String] = []
            for url in urls {
                let name = url.lastPathComponent
                guard RemotePath.isSafeName(name),
                      (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
                    banner = "只能拖入普通文件：\(name)"
                    continue
                }
                let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
                guard size <= TerminalUpload.maximumSize else {
                    banner = "\(name) 太大，请用文件窗口传输"
                    continue
                }
                banner = "正在上传 \(name)…"
                do {
                    let data = try Data(contentsOf: url)
                    let output = try await connection.run(TerminalUpload.script,
                                                          input: TerminalUpload.input(directory: directory, name: name, data: data),
                                                          timeout: .seconds(600), outputLimit: 4096)
                    if let stored = TerminalUpload.storedName(output) {
                        sent.append(stored)
                    } else {
                        banner = "上传 \(name) 失败：\(output.stderr.last ?? "退出码 \(output.status)")"
                    }
                } catch {
                    banner = "上传 \(name) 失败：\(error.localizedDescription)"
                }
            }
            if !sent.isEmpty {
                banner = "已上传到 \(directory)：\(sent.joined(separator: "、"))"
                try? await Task.sleep(for: .seconds(4))
                if banner?.hasPrefix("已上传") == true { banner = nil }
            }
        }
    }
}

/// The SwiftTerm view, plus file drops and link handling for one pane.
final class SoleilTerminalView: LocalProcessTerminalView {
    weak var pane: SSHTerminalPane?

    override init(frame: CGRect) {
        super.init(frame: frame)
        registerForDraggedTypes([.fileURL])
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        registerForDraggedTypes([.fileURL])
    }

    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted, let pane { MainActor.assumeIsolated { pane.onFocus?(pane) } }
        return accepted
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        sender.draggingPasteboard.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
            ? .copy : []
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        guard let urls = sender.draggingPasteboard.readObjects(forClasses: [NSURL.self],
                                                               options: [.urlReadingFileURLsOnly: true]) as? [URL],
              !urls.isEmpty, let pane else { return false }
        MainActor.assumeIsolated { pane.upload(urls) }
        return true
    }

    override func requestOpenLink(source: TerminalView, request: TerminalLinkRequest) {
        guard let pane else { return }
        MainActor.assumeIsolated { pane.openLink(request.link) }
    }

    override func pointerShowsHand(overLink link: String, isExplicit: Bool) -> Bool { true }
}

enum TerminalAppearance {
    static let fontSizeKey = "terminalFontSize"
    static var fontSize: Double {
        let value = UserDefaults.standard.double(forKey: fontSizeKey)
        return value >= 9 && value <= 28 ? value : 13
    }
}

/// `sudo` and `su` password prompts.
enum TerminalPrompt {
    static func isPasswordPrompt(_ line: String) -> Bool {
        let text = line.trimmingCharacters(in: .whitespaces)
        if text.range(of: #"^\[sudo\] (password for|.*的密码)[^:：]*[:：]$"#, options: .regularExpression) != nil {
            return true
        }
        return text == "Password:" || text == "密码：" || text == "密码:"
    }
}

/// Terminal output logs: `~/Library/Logs/Soleil/Terminal/<alias>/<yyyy-MM-dd HH.mm.ss>.log` (0600).
enum TerminalLog {
    static func file(for alias: String) -> URL? {
        let safe = alias.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) || "-_.".unicodeScalars.contains($0)
            ? String($0) : "_" }.joined()
        let folder = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Soleil/Terminal", isDirectory: true)
            .appendingPathComponent(safe, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        } catch {
            return nil
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH.mm.ss"
        let url = folder.appendingPathComponent(formatter.string(from: Date()) + ".log")
        FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
        return url
    }

    static var folder: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Soleil/Terminal", isDirectory: true)
    }
}
