import Foundation

/// Power actions on the SSH server. Never handles a sudo password: only `sudo -n`.
public enum RemotePowerAction: String, CaseIterable, Identifiable, Sendable {
    case displaySleep, sleep, restart, shutdown

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .displaySleep: return "关闭显示器"
        case .sleep: return "睡眠"
        case .restart: return "重启"
        case .shutdown: return "关机"
        }
    }

    /// Present tense for progress text: "正在重启".
    public var progressTitle: String {
        switch self {
        case .displaySleep: return "正在关闭显示器"
        case .sleep: return "正在让它睡眠"
        case .restart: return "正在重启"
        case .shutdown: return "正在关机"
        }
    }

    /// Whether the action ends sessions and transfers on that machine.
    public var disconnects: Bool { self != .displaySleep }

    /// Windows has no display-off command an SSH session could use (it is not in the user's desktop session).
    public func isAvailable(on system: RemoteSystem?) -> Bool {
        !(self == .displaySleep && system == .windows)
    }

    public static func available(on system: RemoteSystem?) -> [RemotePowerAction] {
        allCases.filter { $0.isAvailable(on: system) }
    }

    static let marker = "SOLEIL-POWER"

    public func script(for system: RemoteSystem) -> RemoteScript {
        switch system {
        case .macOS: return .posix(Self.posixPrelude + macOS)
        case .linux: return .posix(Self.posixPrelude + linux)
        case .windows: return .powershell(RemoteScript.powershellPreamble + windows)
        }
    }

    static let posixPrelude = """
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    done_with() { echo "\(marker) $1"; exit 0; }

    """

    /// Restart and shut down first ask loginwindow (works for the signed-in user without
    /// sudo), then try `sudo -n`. `rest` and `shut` are kAERestart and kAEShutDown: no
    /// confirmation dialog, which nobody could answer on a headless Mac (`rrst`/`rsdn` show one).
    private var macOS: String {
        switch self {
        case .displaySleep:
            return "pmset displaysleepnow && done_with pmset\n" + Self.needsAdmin
        case .sleep:
            return "pmset sleepnow >/dev/null && done_with pmset\n" + Self.needsAdmin
        case .restart:
            return Self.loginwindow("aevtrest") + "sudo -n /sbin/shutdown -r now >/dev/null 2>&1 && done_with sudo\n"
                + Self.needsAdmin
        case .shutdown:
            return Self.loginwindow("aevtshut") + "sudo -n /sbin/shutdown -h now >/dev/null 2>&1 && done_with sudo\n"
                + Self.needsAdmin
        }
    }

    private static func loginwindow(_ event: String) -> String {
        "osascript -e 'with timeout of 10 seconds' -e 'tell application \"loginwindow\" to «event \(event)»' "
            + "-e 'end timeout' >/dev/null 2>&1 && done_with loginwindow\n"
    }

    private var linux: String {
        let verb: String
        switch self {
        case .displaySleep: return "loginctl lock-sessions && done_with loginctl\n" + Self.needsAdmin
        case .sleep: verb = "suspend"
        case .restart: verb = "reboot"
        case .shutdown: verb = "poweroff"
        }
        return "systemctl --no-ask-password \(verb) >/dev/null 2>&1 && done_with systemctl\n"
            + "sudo -n systemctl \(verb) >/dev/null 2>&1 && done_with sudo\n" + Self.needsAdmin
    }

    private var windows: String {
        let command: String
        switch self {
        case .displaySleep: return "[Console]::Out.Write('\(Self.marker) unsupported')\n"
        case .sleep: command = "rundll32.exe powrprof.dll,SetSuspendState 0,1,0"
        case .restart: command = "shutdown.exe /r /t 0"
        case .shutdown: command = "shutdown.exe /s /t 0"
        }
        return """
        & \(command)
        if ($LASTEXITCODE -eq 0 -or $null -eq $LASTEXITCODE) { [Console]::Out.Write('\(Self.marker) windows') }
        else { [Console]::Out.Write('\(Self.marker) needs-admin') }

        """
    }

    private static let needsAdmin = "echo \"\(marker) needs-admin\"\nexit 3\n"

    /// A sudoers line the user can add on the server, for the error text.
    public func sudoersExample(system: RemoteSystem, user: String) -> String? {
        let account = user.isEmpty ? "<用户名>" : user
        switch (system, self) {
        case (.macOS, .restart), (.macOS, .shutdown):
            return "\(account) ALL=(root) NOPASSWD: /sbin/shutdown"
        case (.linux, .sleep), (.linux, .restart), (.linux, .shutdown):
            return "\(account) ALL=(root) NOPASSWD: /usr/bin/systemctl suspend, /usr/bin/systemctl reboot, "
                + "/usr/bin/systemctl poweroff"
        default:
            return nil
        }
    }
}

/// What happened after a power command.
public enum RemotePowerOutcome: Equatable, Sendable {
    /// The server accepted it; `method` says how (`loginwindow`, `sudo`, `pmset`, …).
    case sent(method: String)
    /// The connection dropped right away, as it does when a machine goes down.
    case connectionClosed
    /// Only an administrator may do this; nothing asked for a sudo password.
    case needsAdministrator
    case unsupported
    case failed(String)

    public static func from(output: RemoteCommandOutput) -> RemotePowerOutcome {
        let line = output.text.split(whereSeparator: \.isNewline).last { $0.hasPrefix(RemotePowerAction.marker) }
        guard let line else {
            let detail = output.stderr.last { !$0.isEmpty } ?? "远程命令没有给出结果（退出码 \(output.status)）。"
            return .failed(detail)
        }
        let method = line.dropFirst(RemotePowerAction.marker.count).trimmingCharacters(in: .whitespaces)
        switch method {
        case "needs-admin": return .needsAdministrator
        case "unsupported": return .unsupported
        default: return .sent(method: method)
        }
    }

    public static func from(error: RemoteCommandError) -> RemotePowerOutcome {
        switch error {
        case .connectionFailed, .timedOut: return .connectionClosed
        default: return .failed(error.message)
        }
    }

    public var succeeded: Bool {
        switch self {
        case .sent, .connectionClosed: return true
        default: return false
        }
    }
}

/// Keeps the SSH server awake during a session. Each run starts a detached
/// `caffeinate -dims -t 600` (macOS) or `systemd-inhibit … sleep 600` (Linux) and returns at
/// once; Soleil runs it every 5 minutes, so it lapses within 10 minutes even if Soleil crashes.
public enum RemoteKeepAwake {
    public static let interval: Duration = .seconds(300)

    public static let script = RemoteScript.posix(#"""
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    case $(uname -s) in
      Darwin) nohup caffeinate -dims -t 600 >/dev/null 2>&1 </dev/null & echo "SOLEIL-AWAKE caffeinate" ;;
      Linux)
        if command -v systemd-inhibit >/dev/null 2>&1; then
          nohup systemd-inhibit --what=idle:sleep --who=Soleil --why=remote-session sleep 600 >/dev/null 2>&1 </dev/null &
          echo "SOLEIL-AWAKE systemd-inhibit"
        else
          echo "SOLEIL-AWAKE unsupported"
        fi ;;
      *) echo "SOLEIL-AWAKE unsupported" ;;
    esac

    """#)
}
