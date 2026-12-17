import Foundation

/// Checks and restarts the remote desktop service on the SSH server, and the macOS
/// screen sharing fallback. Every script is fixed; names and ports reach it on stdin
/// (POSIX) or as validated integers (PowerShell).
public enum RDPServiceRescue {
    static let header = "SOLEIL-RESCUE-V1"
    static let marker = "SOLEIL-RESCUE"
    public static let screenSharingPort = 5900

    /// Rescue needs the RDP server to be the SSH server itself: a tunnel to its loopback,
    /// or the same host name for both.
    public static func applies(to profile: ConnectionProfile) -> Bool {
        let ssh = profile.tunnel
        guard ssh.isConfigured else { return false }
        switch profile.remote.serviceOnSSHServer {
        case .yes: return true
        case .no: return false
        case .automatic: break
        }
        let rdpHost = profile.host.trimmingCharacters(in: .whitespaces).lowercased()
        if ssh.enabled, ["localhost", "127.0.0.1", "::1", "[::1]"].contains(rdpHost) { return true }
        return rdpHost == ssh.trimmedHost.lowercased()
    }

    /// Background discovery only knows how to probe the SSH server directly.
    public static func canDetect(_ profile: ConnectionProfile) -> Bool {
        applies(to: profile) && !profile.tunnel.hasJumpHosts
    }

    public static func portLabel(_ port: Int) -> String { "端口 " + String(port) }

    /// The local end of the screen sharing tunnel: stable per device, 50000–59999, so
    /// it never meets the RDP tunnel ports (40000–49999).
    public static func localScreenSharingPort(for id: UUID) -> Int {
        var hash: UInt32 = 2_166_136_261
        for byte in id.uuidString.utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 16_777_619
        }
        return 50_000 + Int(hash % 10_000)
    }

    /// The process the restart and status scripts look for (N2's process name, or the default).
    public static func processName(for profile: ConnectionProfile, system: RemoteSystem) -> String {
        let name = profile.diagnostics.remoteProcessName.trimmingCharacters(in: .whitespaces)
        if !name.isEmpty, RemoteLoadSampler.isValidProcessName(name) { return name }
        switch system {
        case .macOS: return "ProRDP"
        case .linux: return "xrdp"
        case .windows: return "TermService"
        }
    }

    // MARK: Status

    /// The status script and its stdin.
    public static func status(system: RemoteSystem, processName: String, port: Int) -> (RemoteScript, Data?) {
        switch system {
        case .macOS, .linux:
            return (.posix(posixPrelude + posixStatus), Data("\(processName)\n\(port)\n".utf8))
        case .windows:
            return (.powershell(RemoteScript.powershellPreamble + windowsStatus(port: port)), nil)
        }
    }

    /// Only whether `port` is listening (Z1, and screen sharing).
    public static func listening(system: RemoteSystem, port: Int) -> (RemoteScript, Data?) {
        status(system: system, processName: "", port: port)
    }

    static let posixPrelude = #"""
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    IFS= read -r name || true
    IFS= read -r port || true
    case $port in ''|*[!0-9]*) port=3389 ;; esac
    listening() {
      case $(uname -s) in
        Darwin) netstat -anv -p tcp 2>/dev/null | awk -v p=".$1" '$6 == "LISTEN" && substr($4, length($4) - length(p) + 1) == p { f = 1 } END { exit !f }' ;;
        *) ss -ltnH 2>/dev/null | awk -v p=":$1" 'substr($4, length($4) - length(p) + 1) == p { f = 1 } END { exit !f }' ;;
      esac
    }

    """#

    private static let posixStatus = #"""
    echo SOLEIL-RESCUE-V1
    if listening "$port"; then printf 'listening\t1\n'; else printf 'listening\t0\n'; fi
    [ -n "$name" ] || exit 0
    if [ "$(uname -s)" = Linux ] && command -v systemctl >/dev/null 2>&1; then
      printf 'service\t%s\n' "$(systemctl is-active "$name" 2>/dev/null)"
    fi
    for pid in $(pgrep -x "$name" 2>/dev/null); do
      printf 'process\t%s\t%s\t%s\n' "$pid" "$(ps -o etime= -p "$pid" | tr -d ' ')" "$(ps -o comm= -p "$pid")"
    done
    if [ "$(uname -s)" = Darwin ]; then
      for pid in $(pgrep -x "$name" 2>/dev/null); do
        launchctl list 2>/dev/null | awk -v p="$pid" '$1 == p { printf "launchd\t%s\n", $3 }'
      done
    fi

    """#

    private static func windowsStatus(port: Int) -> String {
        """
        '\(header)'
        $l = Get-NetTCPConnection -LocalPort \(port) -State Listen -ErrorAction SilentlyContinue
        "listening`t" + [int][bool]$l
        $s = Get-CimInstance Win32_Service -Filter "Name='TermService'"
        if ($s) {
          "service`t" + $s.State.ToLower()
          $p = $null
          if ($s.ProcessId -gt 0) { $p = Get-Process -Id $s.ProcessId -ErrorAction SilentlyContinue }
          if ($p) {
            $t = (Get-Date) - $p.StartTime
            "process`t" + $s.ProcessId + "`t" + [int]$t.TotalSeconds + "`t" + $p.Path
          }
        }

        """
    }

    public struct Status: Equatable, Sendable {
        public struct Process: Equatable, Sendable {
            public var pid: Int
            /// How long it has run, when the server said.
            public var uptime: TimeInterval?
            public var executable: String
            public var label: String { "进程 " + String(pid) }
        }

        public var listening: Bool
        /// `systemctl is-active` (Linux) or the Windows service state, lowercased.
        public var service: String?
        public var processes: [Process]
        /// launchd jobs owning those processes (macOS); `application.*` jobs are plain apps.
        public var launchdLabels: [String]

        /// The `.app` that runs the process, from its executable path.
        public var applicationPath: String? {
            for process in processes {
                if let range = process.executable.range(of: ".app/") {
                    return String(process.executable[..<range.lowerBound]) + ".app"
                }
            }
            return nil
        }

        /// A LaunchAgent label, when a real agent (not LaunchServices) started the process.
        public var launchAgentLabel: String? {
            launchdLabels.first { !$0.hasPrefix("application.") }
        }

        public var isRunning: Bool {
            !processes.isEmpty || service == "active" || service == "running"
        }
    }

    public static func parseStatus(_ text: String) -> Status? {
        var lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "\r")) }
        guard let start = lines.firstIndex(of: header) else { return nil }
        lines.removeFirst(start + 1)
        var status = Status(listening: false, service: nil, processes: [], launchdLabels: [])
        var sawListening = false
        for line in lines {
            let fields = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            guard let key = fields.first else { continue }
            switch key {
            case "listening" where fields.count >= 2:
                status.listening = fields[1].trimmingCharacters(in: .whitespaces) == "1"
                sawListening = true
            case "service" where fields.count >= 2:
                let value = fields[1].trimmingCharacters(in: .whitespaces).lowercased()
                status.service = value.isEmpty ? nil : value
            case "process" where fields.count >= 4:
                guard let pid = Int(fields[1]) else { continue }
                status.processes.append(Status.Process(pid: pid, uptime: parseElapsed(fields[2]),
                                                       executable: fields[3...].joined(separator: "\t")))
            case "launchd" where fields.count >= 2 && !fields[1].isEmpty:
                status.launchdLabels.append(fields[1])
            default:
                continue
            }
        }
        return sawListening ? status : nil
    }

    /// `ps -o etime` (`[[dd-]hh:]mm:ss`) or plain seconds (Windows script).
    static func parseElapsed(_ raw: String) -> TimeInterval? {
        let value = raw.trimmingCharacters(in: .whitespaces)
        if let seconds = Int(value) { return TimeInterval(seconds) }
        var days = 0
        var clock = Substring(value)
        if let dash = value.firstIndex(of: "-") {
            guard let parsed = Int(value[..<dash]) else { return nil }
            days = parsed
            clock = value[value.index(after: dash)...]
        }
        let parts = clock.split(separator: ":").map { Int($0) }
        guard (2...3).contains(parts.count), parts.allSatisfy({ $0 != nil }) else { return nil }
        let numbers = parts.compactMap { $0 }
        let (hours, minutes, seconds) = numbers.count == 3 ? (numbers[0], numbers[1], numbers[2])
                                                           : (0, numbers[0], numbers[1])
        return TimeInterval(((days * 24 + hours) * 60 + minutes) * 60 + seconds)
    }

    // MARK: Restart

    /// The restart script and its stdin, or nil when the custom command is empty.
    public static func restart(system: RemoteSystem, processName: String, method: RDPServiceRestart)
        -> (RemoteScript, Data?)? {
        if method.method == .custom {
            let command = method.trimmedCommand
            guard !command.isEmpty, !command.containsControlCharacter else { return nil }
            switch system {
            case .windows:
                return (.powershell(RemoteScript.powershellPreamble + command + "\n"
                                    + "if ($?) { '\(marker) custom' } else { '\(marker) failed custom' }\n"), nil)
            default:
                return (.posix(command + "\nstatus=$?\n[ $status -eq 0 ] && echo '\(marker) custom' "
                               + "|| echo \"\(marker) failed custom $status\"\n"), nil)
            }
        }
        switch system {
        case .macOS:
            let mode: String
            let value: String
            switch method.method {
            case .launchAgent: (mode, value) = ("agent", method.trimmedLabel)
            case .application: (mode, value) = ("app", method.trimmedApplication)
            default: (mode, value) = ("auto", "")
            }
            return (.posix(macRestart), Data("\(processName)\n\(mode)\n\(value)\n".utf8))
        case .linux:
            return (.posix(linuxRestart), Data("\(processName)\n".utf8))
        case .windows:
            return (.powershell(RemoteScript.powershellPreamble + windowsRestart), nil)
        }
    }

    private static let macRestart = #"""
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    IFS= read -r name || true
    IFS= read -r mode || true
    IFS= read -r value || true
    [ -n "$name" ] || name=ProRDP
    pids=$(pgrep -x "$name" 2>/dev/null)
    first=$(printf '%s\n' $pids | head -n 1)
    if [ "$mode" = auto ] && [ -n "$first" ]; then
      label=$(launchctl list 2>/dev/null | awk -v p="$first" '$1 == p { print $3; exit }')
      case $label in ''|application.*) ;; *) mode=agent; value=$label ;; esac
    fi
    if [ "$mode" = agent ]; then
      launchctl kickstart -k "gui/$(id -u)/$value" >/dev/null 2>&1 && { echo "SOLEIL-RESCUE launchagent $value"; exit 0; }
      echo "SOLEIL-RESCUE failed launchctl"
      exit 3
    fi
    app=
    if [ "$mode" = app ]; then
      app=$value
    else
      if [ -n "$first" ]; then
        exe=$(ps -o comm= -p "$first")
        case $exe in *.app/*) app="${exe%%.app/*}.app" ;; esac
      fi
      if [ -z "$app" ]; then
        for candidate in /Applications/*.app "$HOME"/Applications/*.app; do
          if [ -x "$candidate/Contents/MacOS/$name" ]; then app=$candidate; break; fi
        done
      fi
    fi
    if [ -z "$app" ]; then echo "SOLEIL-RESCUE not-found"; exit 3; fi
    for pid in $pids; do kill -TERM "$pid" 2>/dev/null; done
    for pid in $pids; do
      i=0
      while kill -0 "$pid" 2>/dev/null && [ $i -lt 20 ]; do sleep 0.5; i=$((i + 1)); done
      kill -KILL "$pid" 2>/dev/null
    done
    if open -a "$app" >/dev/null 2>&1; then echo "SOLEIL-RESCUE app $app"; exit 0; fi
    echo "SOLEIL-RESCUE failed open"
    exit 3

    """#

    private static let linuxRestart = #"""
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    IFS= read -r name || true
    [ -n "$name" ] || name=xrdp
    systemctl --no-ask-password restart "$name" >/dev/null 2>&1 && { echo "SOLEIL-RESCUE systemctl"; exit 0; }
    sudo -n systemctl restart "$name" >/dev/null 2>&1 && { echo "SOLEIL-RESCUE sudo"; exit 0; }
    echo "SOLEIL-RESCUE needs-admin"
    exit 3

    """#

    private static let windowsRestart = """
    try {
      Restart-Service TermService -Force -ErrorAction Stop
      '\(marker) service'
    } catch [Microsoft.PowerShell.Commands.ServiceCommandException] {
      if ($_.Exception.InnerException -is [System.ComponentModel.Win32Exception] -and
          $_.Exception.InnerException.NativeErrorCode -eq 5) { '\(marker) needs-admin' }
      else { '\(marker) failed ' + $_.Exception.Message }
    } catch { '\(marker) failed ' + $_.Exception.Message }

    """

    public enum RestartOutcome: Equatable, Sendable {
        case restarted(how: String)
        case needsAdministrator
        /// No app or agent was found to restart.
        case notFound
        case failed(String)
    }

    public static func parseRestart(_ output: RemoteCommandOutput) -> RestartOutcome {
        let line = output.text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
            .last { $0.hasPrefix(marker + " ") }
        guard let line else {
            return .failed(output.stderr.last { !$0.isEmpty } ?? "远程命令没有给出结果（退出码 \(output.status)）。")
        }
        let rest = String(line.dropFirst(marker.count + 1))
        if rest == "needs-admin" { return .needsAdministrator }
        if rest == "not-found" { return .notFound }
        if rest.hasPrefix("failed") {
            let detail = rest.dropFirst("failed".count).trimmingCharacters(in: .whitespaces)
            let stderr = output.stderr.last { !$0.isEmpty }
            return .failed(stderr ?? (detail.isEmpty ? "重启没有成功。" : detail))
        }
        return .restarted(how: rest)
    }

    // MARK: Screen sharing (macOS)

    /// Turns on Screen Sharing with `sudo -n` only; never asks for a password.
    public static let enableScreenSharing = RemoteScript.posix(#"""
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    sudo -n launchctl enable system/com.apple.screensharing >/dev/null 2>&1 || { echo "SOLEIL-RESCUE needs-admin"; exit 3; }
    sudo -n launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.screensharing.plist >/dev/null 2>&1
    echo "SOLEIL-RESCUE screensharing"

    """#)

    /// ssh `-O forward` arguments that add the screen sharing forward to an existing login.
    public static func forwardArguments(controlPath: String, host: String, localPort: Int, cancel: Bool = false) -> [String] {
        ["-F", "/dev/null", "-o", "BatchMode=yes", "-S", controlPath, "-O", cancel ? "cancel" : "forward",
         "-L", "127.0.0.1:\(localPort):127.0.0.1:\(screenSharingPort)", "--", host]
    }

    /// `vnc://` for the system Screen Sharing app; it asks for its own login.
    public static func screenSharingURL(host: String, port: Int? = nil) -> URL? {
        let bare = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
        // Host names and IP literals only: nothing that could add a user, path or query.
        guard !bare.isEmpty, bare.unicodeScalars.allSatisfy({
            $0.isASCII && (CharacterSet.alphanumerics.contains($0) || ".-:_%".unicodeScalars.contains($0))
        }) else { return nil }
        let authority = bare.contains(":") ? "[\(bare)]" : bare
        return URL(string: "vnc://" + authority + (port.map { ":\($0)" } ?? ""))
    }
}

extension RDPServiceRestart {
    /// What the editor's preview shows for this method.
    public func preview(system: RemoteSystem?, processName: String) -> String {
        switch method {
        case .custom: return trimmedCommand
        case .launchAgent: return "launchctl kickstart -k gui/<uid>/\(trimmedLabel)"
        case .application: return "退出 \(processName)，再 open -a \(ShellWords.quote(trimmedApplication))"
        case .automatic:
            switch system {
            case .windows: return "Restart-Service TermService -Force"
            case .linux: return "systemctl restart \(processName)（失败时 sudo -n）"
            case .macOS: return "LaunchAgent 用 launchctl kickstart -k；App 先退出 \(processName)，再用 open -a 打开"
            case nil: return "先识别远程系统"
            }
        }
    }
}
