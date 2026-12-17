import Darwin
import Foundation

/// One-click key login. Picks `~/.ssh/id_ed25519` (if it has no passphrase) or makes
/// `~/.ssh/soleil_ed25519` without one: ssh-keygen only takes a passphrase from argv or a
/// terminal, both against the password rules. The public key reaches the server on stdin.
public enum SSHKeySetup {
    public struct Key: Equatable, Sendable {
        public var path: String
        /// One `authorized_keys` line.
        public var publicKey: String
        /// `SHA256:…`.
        public var fingerprint: String
        public var wasCreated: Bool
    }

    public enum SetupError: Error, Equatable, Sendable {
        case keygenFailed(String)
        case unreadablePublicKey(String)
        case needsPassphrase(String)

        public var message: String {
            switch self {
            case .keygenFailed(let detail): return "ssh-keygen 没有成功：\(detail)"
            case .unreadablePublicKey(let path): return "读不到公钥 \(path).pub。"
            case .needsPassphrase(let path): return "\(path) 需要口令，免密登录只能用没有口令的私钥。"
            }
        }
    }

    public static var sshDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh", isDirectory: true)
    }

    static let keygen = URL(fileURLWithPath: "/usr/bin/ssh-keygen")

    /// The existing default key when it opens without a passphrase, else Soleil's own key
    /// (created when missing).
    public static func chooseKey(in directory: URL = sshDirectory, comment: String = defaultComment)
        async throws(SetupError) -> Key {
        if let key = await existingKey(in: directory) { return key }
        let path = newKeyPath(in: directory)
        guard !FileManager.default.fileExists(atPath: path) else {
            throw .keygenFailed("\(path) 已存在但需要口令，请在终端里处理它。")
        }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        let output: RemoteCommandOutput
        do {
            output = try await RemoteCommandRunner.run(arguments: ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", path],
                                                       timeout: .seconds(20), executableURL: keygen)
        } catch {
            throw .keygenFailed(error.message)
        }
        guard output.succeeded else { throw .keygenFailed(output.stderr.last ?? "退出码 \(output.status)") }
        chmod(path, 0o600)
        guard let key = await describe(path, created: true) else { throw .unreadablePublicKey(path) }
        return key
    }

    /// A key that already exists and opens without a passphrase, if any; creates nothing.
    /// `leordp_ed25519` is the key that versions released under the app's earlier name created.
    public static func existingKey(in directory: URL = sshDirectory) async -> Key? {
        for name in ["id_ed25519", "soleil_ed25519", "leordp_ed25519"] {
            let path = directory.appendingPathComponent(name).path
            guard FileManager.default.fileExists(atPath: path) else { continue }
            if await opensWithoutPassphrase(path), let key = await describe(path, created: false) { return key }
        }
        return nil
    }

    /// A key the user picked: it has to open without a passphrase.
    public static func usableKey(at path: String) async throws(SetupError) -> Key {
        guard await opensWithoutPassphrase(path) else { throw .needsPassphrase(path) }
        guard let key = await describe(path, created: false) else { throw .unreadablePublicKey(path) }
        return key
    }

    /// Where a new key goes when no existing one can be used.
    public static func newKeyPath(in directory: URL = sshDirectory) -> String {
        directory.appendingPathComponent("soleil_ed25519").path
    }

    public static var defaultComment: String {
        let host = ProcessInfo.processInfo.hostName.split(separator: ".").first.map(String.init) ?? "mac"
        let safe = host.unicodeScalars.filter { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "-") }
        return "soleil@" + (safe.isEmpty ? "mac" : String(String.UnicodeScalarView(safe)))
    }

    /// `ssh-keygen -y -P ""` fails when the key needs a passphrase.
    static func opensWithoutPassphrase(_ path: String) async -> Bool {
        let output = try? await RemoteCommandRunner.run(arguments: ["-y", "-P", "", "-f", path], timeout: .seconds(10),
                                                        executableURL: keygen)
        return output?.succeeded == true
    }

    static func describe(_ path: String, created: Bool) async -> Key? {
        guard let line = try? String(contentsOfFile: path + ".pub", encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines), !line.isEmpty, !line.contains("\n") else { return nil }
        let output = try? await RemoteCommandRunner.run(arguments: ["-l", "-E", "sha256", "-f", path + ".pub"],
                                                        timeout: .seconds(10), executableURL: keygen)
        let fingerprint = output?.text.split(separator: " ").first { $0.hasPrefix("SHA256:") }.map(String.init) ?? ""
        return Key(path: path, publicKey: line, fingerprint: fingerprint, wasCreated: created)
    }

    /// Appends the key from stdin once; running it again adds nothing.
    public static let installScript = RemoteScript.posix(#"""
    umask 077
    mkdir -p ~/.ssh
    key=$(cat)
    case $key in ssh-*|ecdsa-*|sk-*) ;; *) echo "SOLEIL-KEY bad-key"; exit 3 ;; esac
    if grep -qxF "$key" ~/.ssh/authorized_keys 2>/dev/null; then echo "SOLEIL-KEY present"; exit 0; fi
    printf '%s\n' "$key" >> ~/.ssh/authorized_keys && echo "SOLEIL-KEY added"

    """#)

    /// Windows OpenSSH: the key from stdin goes to `administrators_authorized_keys` when the account
    /// is an administrator and `sshd_config` sends administrators there (the default), else to the
    /// user's `.ssh\authorized_keys`. The administrators file keeps only Administrators and SYSTEM
    /// (by SID, so localized group names do not matter), or sshd ignores it.
    public static let windowsInstallScript = RemoteScript.powershell(RemoteScript.powershellPreamble + #"""
    $key = [Console]::In.ReadLine()
    if ($key) { $key = $key.Trim() }
    if (-not $key -or $key -notmatch '^(ssh-|ecdsa-|sk-)[^\x00-\x1f]+$') { [Console]::Out.Write('SOLEIL-KEY bad-key'); exit 3 }
    $admin = (whoami /groups) -match 'S-1-5-32-544'
    $config = Join-Path $env:ProgramData 'ssh\sshd_config'
    $adminFile = $false
    if ($admin -and (Test-Path $config)) {
        $adminFile = [bool](Get-Content $config | Where-Object { $_ -match '^\s*AuthorizedKeysFile\s+.*administrators_authorized_keys' })
    }
    if ($adminFile) {
        $file = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
    } else {
        $dir = Join-Path $env:USERPROFILE '.ssh'
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $file = Join-Path $dir 'authorized_keys'
    }
    if ((Test-Path $file) -and ((Get-Content $file) | Where-Object { $_.Trim() -eq $key })) {
        [Console]::Out.Write('SOLEIL-KEY present'); exit 0
    }
    $prefix = ''
    if ((Test-Path $file) -and (Get-Item $file).Length -gt 0) {
        $bytes = [IO.File]::ReadAllBytes($file)
        if ($bytes[$bytes.Length - 1] -ne 10) { $prefix = "`n" }
    }
    try {
        [IO.File]::AppendAllText($file, $prefix + $key + "`n", (New-Object Text.UTF8Encoding $false))
    } catch {
        [Console]::Out.Write('SOLEIL-KEY denied ' + $file); exit 4
    }
    if ($adminFile) { icacls $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null }
    [Console]::Out.Write('SOLEIL-KEY added')
    """#)

    public enum InstallOutcome: Equatable, Sendable {
        case added, alreadyPresent
        case failed(String)
    }

    public static func installOutcome(_ output: RemoteCommandOutput) -> InstallOutcome {
        if output.text.contains("SOLEIL-KEY added") { return .added }
        if output.text.contains("SOLEIL-KEY present") { return .alreadyPresent }
        if let range = output.text.range(of: "SOLEIL-KEY denied ") {
            let file = output.text[range.upperBound...].split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
            return .failed("没有权限写入 \(file)。管理员账户需要以管理员身份登录 SSH。")
        }
        if output.text.contains("SOLEIL-KEY bad-key") { return .failed("公钥格式不对。") }
        return .failed(output.stderr.last { !$0.isEmpty } ?? "远程没有写入 authorized_keys（退出码 \(output.status)）。")
    }

    /// A login that may use only this key: no password, no agent, no prompt. `exit 0` ends the
    /// login under every remote shell (sh, fish, cmd.exe, PowerShell).
    public static func verifyArguments(for options: SSHTunnelOptions, keyPath: String,
                                       additionalOptions: [String] = [], remoteCommand: String = "true") -> [String] {
        ["-T", "-o", "BatchMode=yes", "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no",
         "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-i", keyPath]
            + SSHTunnelCommand.commonArguments
            + additionalOptions
            + SSHTunnelCommand.targetArguments(for: options)
            + ["--", options.trimmedHost, remoteCommand]
    }

    /// The connection after a successful check: key login with this key.
    public static func applying(_ key: Key, to options: SSHTunnelOptions) -> SSHTunnelOptions {
        var updated = options
        updated.authentication = .key
        updated.identityFile = key.path
        return updated
    }

    /// Windows OpenSSH: where the key goes, for the manual steps.
    public static func windowsSteps(user: String) -> [String] {
        let account = user.isEmpty ? "<用户名>" : user
        return [
            "普通账户：把公钥加到 C:\\Users\\\(account)\\.ssh\\authorized_keys（没有就新建）。",
            "管理员账户：加到 C:\\ProgramData\\ssh\\administrators_authorized_keys，并只给 Administrators 和 SYSTEM 读取权限"
                + "（icacls … /inheritance:r /grant Administrators:F /grant SYSTEM:F）。",
            "改完后再点“验证”。",
        ]
    }
}
