import Foundation

/// Reach the RDP host through an SSH server: Soleil runs `ssh -L` for the
/// session and points the engine at the local end. With the tunnel on, the
/// profile's host and port are the RDP server as seen from the SSH server
/// (often `localhost:3389`).
public struct SSHTunnelOptions: Codable, Hashable, Sendable {
    public enum Authentication: String, Codable, CaseIterable, Sendable {
        /// ssh-agent, default keys and `~/.ssh/config`; never asks.
        case automatic
        /// A password, typed or from the Keychain, answered through SSH_ASKPASS.
        case password
        /// One private key file; it must not need a passphrase (or be in the agent).
        case key

        public var title: String {
            switch self {
            case .automatic: return "自动"
            case .password: return "密码"
            case .key: return "指定私钥"
            }
        }
    }

    public var enabled: Bool
    /// Address or a `Host` alias from `~/.ssh/config`.
    public var host: String
    /// nil: 22 or whatever `~/.ssh/config` says.
    public var port: Int?
    /// Empty: the local user name or `~/.ssh/config`.
    public var username: String
    public var authentication: Authentication
    public var identityFile: String
    /// `ProxyJump` value, e.g. `me@bastion:2222`. Jump hosts authenticate with agent and keys only.
    public var jumpHosts: String

    public init(enabled: Bool = false, host: String = "", port: Int? = nil, username: String = "",
                authentication: Authentication = .automatic, identityFile: String = "", jumpHosts: String = "") {
        self.enabled = enabled
        self.host = host
        self.port = port
        self.username = username
        self.authentication = authentication
        self.identityFile = identityFile
        self.jumpHosts = jumpHosts
    }

    enum CodingKeys: String, CodingKey {
        case enabled, host, port, username, authentication, identityFile, jumpHosts
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let defaults = SSHTunnelOptions()
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? defaults.enabled
        host = try c.decodeIfPresent(String.self, forKey: .host) ?? defaults.host
        port = try c.decodeIfPresent(Int.self, forKey: .port)
        username = try c.decodeIfPresent(String.self, forKey: .username) ?? defaults.username
        authentication = (try? c.decodeIfPresent(Authentication.self, forKey: .authentication))
            ?? defaults.authentication
        identityFile = try c.decodeIfPresent(String.self, forKey: .identityFile) ?? defaults.identityFile
        jumpHosts = try c.decodeIfPresent(String.self, forKey: .jumpHosts) ?? defaults.jumpHosts
    }

    var trimmedHost: String { host.trimmingCharacters(in: .whitespaces) }
    var trimmedUsername: String { username.trimmingCharacters(in: .whitespaces) }
    var trimmedJumpHosts: String { jumpHosts.trimmingCharacters(in: .whitespaces) }
    var trimmedIdentityFile: String { identityFile.trimmingCharacters(in: .whitespaces) }

    /// `user@host:port` with the parts that are set, e.g. `maple@192.168.50.198`.
    public var summary: String {
        var text = trimmedHost
        if !trimmedUsername.isEmpty { text = "\(trimmedUsername)@\(text)" }
        if let port { text += ":\(port)" }
        return text
    }

    /// An SSH server is filled in: usable for files (SFTP), and for the tunnel when `enabled`.
    public var isConfigured: Bool { !trimmedHost.isEmpty }

    /// Problems with the SSH settings; empty while neither the tunnel nor a server is set.
    func validationIssues() -> [ValidationIssue] {
        guard enabled || isConfigured else { return [] }
        var issues: [ValidationIssue] = []
        if trimmedHost.isEmpty {
            issues.append(.emptySSHHost)
        } else if !Self.isSafeWord(trimmedHost) {
            issues.append(.invalidSSHField("SSH 主机"))
        }
        if let port, !(1...65535).contains(port) { issues.append(.invalidSSHPort) }
        if !trimmedUsername.isEmpty && !Self.isSafeWord(trimmedUsername) {
            issues.append(.invalidSSHField("SSH 用户名"))
        }
        if !trimmedJumpHosts.isEmpty && !Self.isSafeWord(trimmedJumpHosts) {
            issues.append(.invalidSSHField("跳板机"))
        }
        if authentication == .key {
            if trimmedIdentityFile.isEmpty || !trimmedIdentityFile.hasPrefix("/") || trimmedIdentityFile.containsLineBreak {
                issues.append(.invalidSSHIdentityFile)
            }
        }
        return issues
    }

    /// Non-empty, no whitespace or control characters, and no leading `-`
    /// (ssh would read it as an option).
    static func isSafeWord(_ value: String) -> Bool {
        !value.isEmpty && !value.hasPrefix("-")
            && value.unicodeScalars.allSatisfy { !CharacterSet.whitespacesAndNewlines.contains($0)
                && !CharacterSet.controlCharacters.contains($0) }
    }
}

/// Builds the `ssh` command line for a tunnel.
public enum SSHTunnelCommand {
    public static let executablePath = "/usr/bin/ssh"

    /// - Parameters:
    ///   - controlPath: a ControlMaster socket, so later file transfers can reuse the login.
    public static func arguments(for options: SSHTunnelOptions, localPort: Int, targetHost: String,
                                 targetPort: Int, controlPath: String? = nil,
                                 networkTuning: NetworkTuningOptions = NetworkTuningOptions()) -> [String] {
        var args = [
            "-N", "-T",
            "-L", "127.0.0.1:\(localPort):\(ConnectionProfile.bracketedHost(targetHost)):\(targetPort)",
            "-o", "ExitOnForwardFailure=yes",
        ] + commonArguments + networkTuning.sshArguments
        if let controlPath {
            args += ["-o", "ControlMaster=yes", "-o", "ControlPath=\(controlPath)", "-o", "ControlPersist=no"]
        }
        args += authenticationArguments(for: options)
        args += targetArguments(for: options)
        args.append(options.trimmedHost)
        return args
    }

    /// Keepalive, connect timeout and host key policy, shared by tunnels and SFTP.
    static let commonArguments = [
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "ConnectTimeout=15",
        // Like the RDP certificate's TOFU: new hosts are recorded, changed keys refused.
        "-o", "StrictHostKeyChecking=accept-new",
    ]

    static func authenticationArguments(for options: SSHTunnelOptions) -> [String] {
        switch options.authentication {
        case .automatic:
            return ["-o", "BatchMode=yes"]
        case .key:
            return ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", options.trimmedIdentityFile]
        case .password:
            return ["-o", "BatchMode=no",
                    "-o", "PubkeyAuthentication=no",
                    "-o", "PreferredAuthentications=password,keyboard-interactive",
                    "-o", "NumberOfPasswordPrompts=1"]
        }
    }

    /// `-p`, `-l` and `-J` as set.
    static func targetArguments(for options: SSHTunnelOptions) -> [String] {
        var args: [String] = []
        if let port = options.port { args += ["-p", String(port)] }
        if !options.trimmedUsername.isEmpty { args += ["-l", options.trimmedUsername] }
        if !options.trimmedJumpHosts.isEmpty { args += ["-J", options.trimmedJumpHosts] }
        return args
    }

    /// The same local port for a connection every time (40000–49999), so the
    /// RDP certificate remembered for `127.0.0.1:<port>` stays valid.
    public static func preferredLocalPort(for profileID: UUID) -> Int {
        // FNV-1a over the UUID bytes; Swift's Hasher is seeded per process.
        var hash: UInt32 = 2_166_136_261
        withUnsafeBytes(of: profileID.uuid) { bytes in
            for byte in bytes {
                hash ^= UInt32(byte)
                hash = hash &* 16_777_619
            }
        }
        return 40000 + Int(hash % 10000)
    }
}

/// Why a tunnel could not be set up, from ssh's stderr.
public struct SSHTunnelFailure: Error, Equatable, Sendable {
    public var title: String
    public var detail: String
    /// ssh rejected the password: ask again (and drop a saved one).
    public var passwordRejected: Bool
    public var hostKeyChanged: Bool

    public init(title: String, detail: String, passwordRejected: Bool = false, hostKeyChanged: Bool = false) {
        self.title = title
        self.detail = detail
        self.passwordRejected = passwordRejected
        self.hostKeyChanged = hostKeyChanged
    }

    /// A hint when ssh logged in but could not reach the RDP host from the SSH
    /// server ("channel 2: open failed: connect failed: Connection refused").
    public static func targetUnreachableHint(stderr lines: [String], target: String) -> String? {
        guard let line = lines.last(where: { $0.contains("open failed") }) else { return nil }
        let reason = line.range(of: "open failed:").map { line[$0.upperBound...].trimmingCharacters(in: .whitespaces) }
            ?? line
        return "SSH 服务器连不上 \(target)（\(reason)）。请确认 RDP 主机填的是从 SSH 服务器看到的地址，"
            + "例如服务器本机用 localhost。"
    }

    /// Title when no known cause was found.
    public static let genericTitle = "SSH 隧道没有建立"

    /// Picks the most telling line ssh printed; `server` is `user@host` for messages.
    public static func describe(stderr lines: [String], exitStatus: Int32?, server: String) -> SSHTunnelFailure {
        let text = lines.joined(separator: "\n")
        func has(_ needle: String) -> Bool { text.range(of: needle, options: .caseInsensitive) != nil }
        let last = lines.last { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? ""

        if has("REMOTE HOST IDENTIFICATION HAS CHANGED") || has("Host key verification failed") {
            return SSHTunnelFailure(
                title: "SSH 主机密钥与记录不一致",
                detail: "\(server) 的主机密钥和 ~/.ssh/known_hosts 里记录的不同，可能是服务器重装过，也可能有人在中间拦截。"
                    + "确认安全后，在终端运行 ssh-keygen -R <主机> 删掉旧记录再连接。",
                hostKeyChanged: true)
        }
        if has("Permission denied") || has("Too many authentication failures") {
            return SSHTunnelFailure(
                title: "SSH 登录被拒绝",
                detail: "\(server) 没有接受这次登录。检查用户名和认证方式：密码登录请重新输入密码；"
                    + "自动或私钥登录请确认公钥已经装到服务器上，且私钥没有口令或已加入 ssh-agent。",
                passwordRejected: true)
        }
        if has("Could not resolve hostname") || has("nodename nor servname") {
            return SSHTunnelFailure(title: "找不到 SSH 服务器", detail: "无法解析 \(server) 的地址，请检查主机名。")
        }
        if has("Connection refused") {
            return SSHTunnelFailure(title: "SSH 服务器拒绝连接",
                                    detail: "\(server) 的 SSH 端口没有在监听，或被防火墙拒绝。")
        }
        if has("timed out") {
            return SSHTunnelFailure(title: "连接 SSH 服务器超时",
                                    detail: "在限定时间内没有连上 \(server)，请检查网络和地址。")
        }
        if has("cannot listen to port") || has("Address already in use") || has("Could not request local forwarding") {
            return SSHTunnelFailure(title: "本机端口被占用",
                                    detail: "隧道需要的本机端口已被其他程序占用，请稍后重试。")
        }
        if (has("No such file") && has("identity")) || has("Load key") {
            return SSHTunnelFailure(title: "无法读取私钥", detail: last)
        }
        let status = exitStatus.map { "（ssh 退出码 \($0)）" } ?? ""
        return SSHTunnelFailure(title: genericTitle,
                                detail: last.isEmpty ? "ssh 意外退出\(status)。" : "\(last)\(status)")
    }
}
