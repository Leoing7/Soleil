import Darwin
import Foundation

/// What Soleil keeps about an SSH host besides `~/.ssh/config`, keyed by the Host alias.
public struct SSHHostMeta: Codable, Hashable, Sendable {
    public var group: String
    public var note: String
    /// Typed into the terminal after login, one command per line.
    public var startupCommands: String
    /// Terminals attach to a tmux session that survives disconnects.
    public var useTmux: Bool
    public var tmuxSession: String
    /// Answers `sudo` / `su` password prompts in the terminal with the saved password.
    public var autoSudoPassword: Bool
    /// Terminal output is appended to `~/Library/Logs/Soleil/Terminal/<alias>/<date>.log`.
    public var logOutput: Bool
    /// Log in with a password (asked once, optionally kept in the Keychain) instead of keys only.
    public var passwordLogin: Bool
    /// SFTP favorites (absolute remote paths).
    public var favorites: [String]
    /// The remote desktop device this host belongs to, when the user linked one.
    public var linkedDevice: UUID?
    /// Agents (MCP) may see and use this host (主机 › 分享给 Agent).
    public var agentShare: Bool
    /// The badge colour chosen in the editor; nil picks one from the alias.
    public var avatarColor: AvatarColor?

    public init(group: String = "", note: String = "", startupCommands: String = "", useTmux: Bool = false,
                tmuxSession: String = "soleil", autoSudoPassword: Bool = false, logOutput: Bool = false,
                passwordLogin: Bool = false, favorites: [String] = [], linkedDevice: UUID? = nil,
                agentShare: Bool = false, avatarColor: AvatarColor? = nil) {
        self.group = group
        self.note = note
        self.startupCommands = startupCommands
        self.useTmux = useTmux
        self.tmuxSession = tmuxSession
        self.autoSudoPassword = autoSudoPassword
        self.logOutput = logOutput
        self.passwordLogin = passwordLogin
        self.favorites = favorites
        self.linkedDevice = linkedDevice
        self.agentShare = agentShare
        self.avatarColor = avatarColor
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = SSHHostMeta()
        group = try c.decodeIfPresent(String.self, forKey: .group) ?? d.group
        note = try c.decodeIfPresent(String.self, forKey: .note) ?? d.note
        startupCommands = try c.decodeIfPresent(String.self, forKey: .startupCommands) ?? d.startupCommands
        useTmux = try c.decodeIfPresent(Bool.self, forKey: .useTmux) ?? d.useTmux
        tmuxSession = try c.decodeIfPresent(String.self, forKey: .tmuxSession) ?? d.tmuxSession
        autoSudoPassword = try c.decodeIfPresent(Bool.self, forKey: .autoSudoPassword) ?? d.autoSudoPassword
        logOutput = try c.decodeIfPresent(Bool.self, forKey: .logOutput) ?? d.logOutput
        passwordLogin = try c.decodeIfPresent(Bool.self, forKey: .passwordLogin) ?? d.passwordLogin
        favorites = try c.decodeIfPresent([String].self, forKey: .favorites) ?? d.favorites
        linkedDevice = try c.decodeIfPresent(UUID.self, forKey: .linkedDevice)
        agentShare = try c.decodeIfPresent(Bool.self, forKey: .agentShare) ?? d.agentShare
        avatarColor = (try? c.decodeIfPresent(AvatarColor.self, forKey: .avatarColor)) ?? nil
    }

    /// The tmux session name with only letters, digits, `-` and `_`.
    public var safeTmuxSession: String {
        let kept = tmuxSession.unicodeScalars.filter {
            CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_"
        }
        let name = String(String.UnicodeScalarView(kept))
        return name.isEmpty ? "soleil" : String(name.prefix(40))
    }

    /// The enabled startup commands, in order.
    public var startupLines: [String] {
        startupList.filter(\.enabled).map(\.text)
    }

    /// 登录后执行 as a list. Stored one command per line in `startupCommands`; a turned-off command
    /// keeps its text behind `StartupCommand.offMarker`.
    public var startupList: [StartupCommand] {
        get {
            startupCommands.split(whereSeparator: \.isNewline).map(String.init)
                .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
                .map { line in
                    if line.hasPrefix(StartupCommand.offMarker) {
                        return StartupCommand(text: String(line.dropFirst(StartupCommand.offMarker.count)), enabled: false)
                    }
                    return StartupCommand(text: line, enabled: true)
                }
        }
        set {
            // A pasted command with line breaks becomes one command per line, each keeping the
            // on/off state, so no line of a turned-off command is ever read back as turned on.
            startupCommands = newValue
                .flatMap { command in
                    command.text.split(whereSeparator: \.isNewline).map {
                        StartupCommand(text: $0.trimmingCharacters(in: .whitespaces), enabled: command.enabled)
                    }
                }
                .filter { !$0.text.isEmpty }
                .map { $0.enabled ? $0.text : StartupCommand.offMarker + $0.text }
                .joined(separator: "\n")
        }
    }
}

/// One 登录后执行 command.
public struct StartupCommand: Hashable, Sendable, Identifiable {
    /// Marks a turned-off command in `SSHHostMeta.startupCommands` (a shell comment, so it never runs).
    public static let offMarker = "#off# "

    public var id = UUID()
    public var text: String
    public var enabled: Bool

    public init(text: String, enabled: Bool = true) {
        self.text = text
        self.enabled = enabled
    }
}

/// One SSH host as the list shows it: the alias's own block (editable) or what
/// `~/.ssh/config` resolves for it (read-only, e.g. from an Include or a multi-pattern block).
public struct SSHHostRecord: Identifiable, Hashable, Sendable {
    public var alias: String
    /// Values from the alias's own block, or the resolved ones when it has none.
    public var entry: SSHConfigEntry
    /// Resolved address, user and port (`~/.ssh/config` with Includes and defaults).
    public var resolvedHost: String
    public var resolvedUser: String
    public var resolvedPort: Int?
    public var resolvedJump: String
    public var isEditable: Bool

    public var id: String { alias }

    public var summary: String {
        var text = resolvedHost
        if !resolvedUser.isEmpty { text = "\(resolvedUser)@\(text)" }
        if let resolvedPort, resolvedPort != 22 { text += ":\(resolvedPort)" }
        return text
    }

    /// For `SSHControlMaster` and other commands: ssh gets the alias, so every directive applies.
    public func tunnelOptions(password: Bool) -> SSHTunnelOptions {
        SSHTunnelOptions(enabled: true, host: alias, authentication: password ? .password : .automatic)
    }

    /// Whether a remote desktop device's SSH server is this host.
    public func matches(_ options: SSHTunnelOptions) -> Bool {
        let host = options.trimmedHost
        guard !host.isEmpty else { return false }
        if host == alias { return true }
        guard host.caseInsensitiveCompare(resolvedHost) == .orderedSame else { return false }
        if let port = options.port, port != (resolvedPort ?? 22) { return false }
        let user = options.trimmedUsername
        return user.isEmpty || resolvedUser.isEmpty || user == resolvedUser
    }
}

public enum SSHHostCatalog {
    /// Every literal alias in `~/.ssh/config` and its Includes, in file order.
    public static func load(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
                            document: SSHConfigDocument? = nil) -> [SSHHostRecord] {
        let document = document ?? (try? SSHConfigFile(homeDirectory: homeDirectory).load())
            ?? SSHConfigDocument(text: "")
        let editable = Set(document.editableAliases)
        return SSHHostImport(homeDirectory: homeDirectory).suggestions().map { suggestion in
            let own = editable.contains(suggestion.name) ? document.entry(for: suggestion.name) : nil
            let resolved = SSHConfigEntry(alias: suggestion.name,
                                          hostName: suggestion.hostName == suggestion.name ? "" : suggestion.hostName,
                                          user: suggestion.options.username, port: suggestion.options.port,
                                          proxyJump: suggestion.options.jumpHosts)
            return SSHHostRecord(alias: suggestion.name, entry: own ?? resolved,
                                 resolvedHost: suggestion.hostName, resolvedUser: suggestion.options.username,
                                 resolvedPort: suggestion.options.port, resolvedJump: suggestion.options.jumpHosts,
                                 isEditable: own != nil)
        }
    }
}

/// `ssh` command lines for the SSH tool. ssh always gets the Host alias, so `~/.ssh/config` applies.
public enum SSHHostCommand {
    /// An interactive login for a terminal. With `controlPath` it rides on an existing login and never asks.
    /// - Parameter remoteCommand: e.g. the tmux attach; nil for the login shell.
    public static func terminalArguments(alias: String, controlPath: String?, remoteCommand: String? = nil) -> [String] {
        var args = ["-tt"] + SSHTunnelCommand.commonArguments
        if let controlPath {
            args += ["-o", "ControlMaster=no", "-o", "ControlPath=\(controlPath)"]
        }
        args += ["--", alias]
        if let remoteCommand { args.append(remoteCommand) }
        return args
    }

    /// Attaches to (or creates) a tmux session; falls back to the login shell where tmux is missing.
    /// The text is run by the remote login shell, which may be sh, bash, zsh or fish.
    public static func tmuxCommand(session: String) -> String {
        "command -v tmux >/dev/null 2>&1 && exec tmux new-session -A -s \(session) || exec $SHELL -l"
    }

    /// The Keychain account of a host's password (vault `ssh-host:<alias>`).
    public static let secretPrefix = "ssh-host:"
    public static func secretAccount(alias: String) -> String { secretPrefix + alias }

    /// What the password is bound to: `ssh:user@host:port` as resolved.
    public static func secretBinding(_ record: SSHHostRecord) -> String {
        var text = record.resolvedHost.lowercased()
        if !record.resolvedUser.isEmpty { text = "\(record.resolvedUser)@\(text)" }
        if let port = record.resolvedPort { text += ":\(port)" }
        return "ssh:" + text
    }
}

/// A Codable value in `~/Library/Application Support/Soleil/<name>` (0600 file, 0700 folder).
public struct SSHToolStore<Value: Codable & Sendable>: Sendable {
    public let url: URL

    public init(name: String, base: URL? = nil) {
        let root = base ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Soleil", isDirectory: true)
        url = root.appendingPathComponent(name)
    }

    public func load() -> Value? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(Value.self, from: data)
    }

    public func save(_ value: Value) throws {
        let manager = FileManager.default
        let directory = url.deletingLastPathComponent()
        try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700])
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(value)
        let temporary = directory.appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        guard manager.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        guard Darwin.rename(temporary.path, url.path) == 0 else {
            let code = errno
            try? manager.removeItem(at: temporary)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
    }
}
