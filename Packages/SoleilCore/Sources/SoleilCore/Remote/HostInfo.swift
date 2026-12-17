import Foundation

/// What W1 shows about an SSH server. Cached per device so it can be shown while offline.
public struct HostInfo: Codable, Equatable, Sendable {
    public struct User: Codable, Equatable, Hashable, Sendable {
        public var name: String
        /// Terminal or session, e.g. `console`, `ttys001`, `rdp-tcp#0`.
        public var session: String

        public init(name: String, session: String) {
            self.name = name
            self.session = session
        }
    }

    public var system: RemoteSystem
    public var osName: String?
    public var osVersion: String?
    public var osBuild: String?
    public var computerName: String?
    public var hostname: String?
    /// `hw.model`, DMI product name or `Win32_ComputerSystem.Model`.
    public var model: String?
    /// Marketing name when the system knows it, e.g. "Mac mini".
    public var modelName: String?
    public var bootTime: Date?
    /// The server's clock when the info was read, for the uptime.
    public var serverTime: Date?
    public var cpuCount: Int?
    /// 1, 5 and 15 minute load averages (macOS, Linux).
    public var loadAverage: [Double]
    /// Current processor load (Windows).
    public var cpuPercent: Double?
    public var memoryTotal: Int64?
    public var memoryUsed: Int64?
    public var diskTotal: Int64?
    public var diskFree: Int64?
    public var batteryPercent: Int?
    public var batteryState: String?
    public var users: [User]
    /// Windows: the SSH account is an administrator (matters for AE and AD).
    public var isAdministrator: Bool?
    public var fetchedAt: Date

    public init(system: RemoteSystem, fetchedAt: Date = Date()) {
        self.system = system
        loadAverage = []
        users = []
        self.fetchedAt = fetchedAt
    }

    public var uptime: TimeInterval? {
        guard let bootTime else { return nil }
        let uptime = (serverTime ?? fetchedAt).timeIntervalSince(bootTime)
        return uptime >= 0 ? uptime : nil
    }

    /// "macOS 27.2 (26B123)".
    public var systemDescription: String {
        var text = osName ?? system.title
        if let osVersion, !osVersion.isEmpty, !text.contains(osVersion) { text += " \(osVersion)" }
        if let osBuild, !osBuild.isEmpty { text += "（\(osBuild)）" }
        return text
    }

    /// Other people signed in, besides `account` (the SSH user).
    public func otherUsers(than account: String) -> [User] {
        let me = account.lowercased()
        return users.filter { user in
            let name = user.name.lowercased()
            // Windows reports DOMAIN\name or name; macOS/Linux plain names.
            return name != me && !name.hasSuffix("\\" + me) && !me.isEmpty
        }
    }
}

// MARK: - Detecting the system

public enum RemoteSystemProbe {
    /// Runs on macOS and Linux; fails on Windows (`uname` is unknown to cmd.exe and PowerShell).
    public static let posix = RemoteScript.posix("uname -s")
    public static let windowsMarker = "SOLEIL-WINDOWS"
    public static let windows = RemoteScript.powershell(
        RemoteScript.powershellPreamble + "[Console]::Out.Write('\(windowsMarker)')")

    public static func system(fromPosix output: RemoteCommandOutput) -> RemoteSystem? {
        guard output.succeeded else { return nil }
        return RemoteSystem(uname: output.text.split(whereSeparator: \.isNewline).first.map(String.init) ?? "")
    }

    public static func isWindows(_ output: RemoteCommandOutput) -> Bool {
        output.succeeded && output.text.contains(windowsMarker)
    }
}

// MARK: - Reading host info

public enum HostInfoScript {
    static let header = "SOLEIL-HOSTINFO-V1"

    public static func script(for system: RemoteSystem) -> RemoteScript {
        switch system {
        case .macOS: return .posix(posixPrelude + macOS)
        case .linux: return .posix(posixPrelude + linux)
        case .windows: return .powershell(RemoteScript.powershellPreamble + windows)
        }
    }

    /// `p key value` prints one `key<TAB>value` line, with tabs and extra lines removed.
    static let posixPrelude = #"""
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    p() { printf '%s\t%s\n' "$1" "$(printf '%s' "$2" | tr -d '\t\r' | head -n 1)"; }
    echo \#(header)

    """#

    static let macOSBootSeconds = #"sed -n 's/^{[[:space:]]*sec = \([0-9][0-9]*\),.*/\1/p'"#

    static let macOS = #"""
    p system macOS
    p osName "$(sw_vers -productName)"
    p osVersion "$(sw_vers -productVersion)"
    p osBuild "$(sw_vers -buildVersion)"
    p computerName "$(scutil --get ComputerName 2>/dev/null)"
    p hostname "$(hostname)"
    p model "$(sysctl -n hw.model)"
    p modelName "$(system_profiler SPHardwareDataType 2>/dev/null | awk -F': ' '/Model Name/ { print $2; exit }')"
    p bootTime "$(sysctl -n kern.boottime | \#(macOSBootSeconds))"
    p now "$(date +%s)"
    p cpuCount "$(sysctl -n hw.ncpu)"
    p load "$(sysctl -n vm.loadavg | tr -d '{}')"
    p memTotal "$(sysctl -n hw.memsize)"
    vm_stat | awk '/page size of/ { for (i = 1; i <= NF; i++) if ($i == "of") size = $(i + 1) }
        /^Pages active:/ { active = $NF + 0 }
        /^Pages wired down:/ { wired = $NF + 0 }
        /^Pages occupied by compressor:/ { compressed = $NF + 0 }
        END { if (size) printf "memUsed\t%.0f\n", (active + wired + compressed) * size }'
    df -k / | awk 'NR == 2 { printf "diskTotal\t%.0f\ndiskFree\t%.0f\n", $2 * 1024, $4 * 1024 }'
    pmset -g batt 2>/dev/null | awk -F'\t' '/InternalBattery/ { split($2, f, ";"); gsub(/[^0-9]/, "", f[1]);
        sub(/^ +/, "", f[2]); print "batteryPercent\t" f[1]; print "batteryState\t" f[2]; exit }'
    who | awk 'NF >= 2 { print "user\t" $1 "\t" $2 }'
    """#

    static let linux = #"""
    p system linux
    if [ -r /etc/os-release ]; then
        osname=$(sed -n 's/^NAME=//p' /etc/os-release | tr -d '"')
        osversion=$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"')
    fi
    p osName "${osname:-Linux}"
    p osVersion "$osversion"
    p osBuild "$(uname -r)"
    p hostname "$(hostname 2>/dev/null || cat /proc/sys/kernel/hostname)"
    p model "$(cat /sys/class/dmi/id/product_name 2>/dev/null)"
    p bootTime "$(awk '$1 == "btime" { print $2 }' /proc/stat)"
    p now "$(date +%s)"
    p cpuCount "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN)"
    p load "$(cut -d ' ' -f 1-3 /proc/loadavg)"
    awk '$1 == "MemTotal:" { total = $2 } $1 == "MemAvailable:" { available = $2 }
        END { if (total) { printf "memTotal\t%.0f\n", total * 1024; if (available) printf "memUsed\t%.0f\n", (total - available) * 1024 } }' /proc/meminfo
    df -k / | awk 'NR == 2 { printf "diskTotal\t%.0f\ndiskFree\t%.0f\n", $2 * 1024, $4 * 1024 }'
    for battery in /sys/class/power_supply/BAT*; do
        if [ -r "$battery/capacity" ]; then
            p batteryPercent "$(cat "$battery/capacity")"
            p batteryState "$(cat "$battery/status" 2>/dev/null)"
            break
        fi
    done
    who | awk 'NF >= 2 { print "user\t" $1 "\t" $2 }'
    """#

    static let windows = #"""
    function P($k, $v) { if ($null -ne $v -and "$v" -ne '') { $s = "$v" -replace "[`t`r`n]", ' '; [Console]::Out.Write("$k`t$s`n") } }
    [Console]::Out.Write("\#(header)`n")
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    P system windows
    P osName $os.Caption
    P osVersion $os.Version
    P osBuild $os.BuildNumber
    P computerName $env:COMPUTERNAME
    P hostname $cs.DNSHostName
    P model $cs.Model
    P modelName $cs.Manufacturer
    if ($os.LastBootUpTime) { P bootTime ([DateTimeOffset]$os.LastBootUpTime).ToUnixTimeSeconds() }
    P now ([DateTimeOffset]::UtcNow).ToUnixTimeSeconds()
    P cpuCount $cs.NumberOfLogicalProcessors
    P cpuPercent ((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average)
    P memTotal ([int64]$os.TotalVisibleMemorySize * 1024)
    P memUsed (([int64]$os.TotalVisibleMemorySize - [int64]$os.FreePhysicalMemory) * 1024)
    $d = Get-PSDrive C
    if ($d) { P diskTotal ([int64]$d.Used + [int64]$d.Free); P diskFree ([int64]$d.Free) }
    $b = Get-CimInstance Win32_Battery | Select-Object -First 1
    if ($b) { P batteryPercent $b.EstimatedChargeRemaining; P batteryState $b.BatteryStatus }
    $q = query user 2>$null
    if ($q) { $q | Select-Object -Skip 1 | ForEach-Object { $f = ($_.Trim() -replace '^>', '') -split '\s+'; if ($f.Count -ge 2) { [Console]::Out.Write("user`t$($f[0])`t$($f[1])`n") } } }
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    P isAdmin ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    """#

    /// Parses the script output; nil when it is not host info.
    public static func parse(_ text: String, fetchedAt: Date = Date()) -> HostInfo? {
        let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "\r")) }
        guard let start = lines.firstIndex(of: header) else { return nil }
        var info: HostInfo?
        var pending: [(String, [String])] = []
        for line in lines[(start + 1)...] {
            let fields = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            guard fields.count >= 2 else { continue }
            if fields[0] == "system" {
                guard let system = RemoteSystem(rawValue: fields[1]) else { return nil }
                info = HostInfo(system: system, fetchedAt: fetchedAt)
            } else {
                pending.append((fields[0], Array(fields.dropFirst())))
            }
        }
        guard var info else { return nil }
        func clean(_ value: String) -> String? {
            let trimmed = value.trimmingCharacters(in: .whitespaces)
            return trimmed.isEmpty ? nil : String(trimmed.prefix(200))
        }
        func number(_ value: String) -> Int64? { Int64(value.trimmingCharacters(in: .whitespaces)) }
        for (key, values) in pending {
            let value = values[0]
            switch key {
            case "osName": info.osName = clean(value)
            case "osVersion": info.osVersion = clean(value)
            case "osBuild": info.osBuild = clean(value)
            case "computerName": info.computerName = clean(value)
            case "hostname": info.hostname = clean(value)
            case "model": info.model = clean(value)
            case "modelName": info.modelName = clean(value)
            case "bootTime": info.bootTime = number(value).map { Date(timeIntervalSince1970: TimeInterval($0)) }
            case "now": info.serverTime = number(value).map { Date(timeIntervalSince1970: TimeInterval($0)) }
            case "cpuCount": info.cpuCount = number(value).map(Int.init)
            case "load":
                info.loadAverage = value.split(whereSeparator: \.isWhitespace).prefix(3).compactMap { Double($0) }
            case "cpuPercent":
                info.cpuPercent = Double(value.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: "."))
            case "memTotal": info.memoryTotal = number(value)
            case "memUsed": info.memoryUsed = number(value)
            case "diskTotal": info.diskTotal = number(value)
            case "diskFree": info.diskFree = number(value)
            case "batteryPercent": info.batteryPercent = number(value).map(Int.init)
            case "batteryState": info.batteryState = clean(value).map(batteryStateTitle)
            case "user":
                if let name = clean(value), info.users.count < 50 {
                    info.users.append(HostInfo.User(name: name, session: values.count > 1 ? values[1] : ""))
                }
            case "isAdmin": info.isAdministrator = value.trimmingCharacters(in: .whitespaces).lowercased() == "true"
            default: continue
            }
        }
        return info
    }

    /// pmset, sysfs and `Win32_Battery.BatteryStatus` words in Chinese.
    static func batteryStateTitle(_ raw: String) -> String {
        switch raw.lowercased() {
        case "charging", "6", "7", "8", "9": return "正在充电"
        case "discharging", "1": return "使用电池"
        case "charged", "full", "3": return "已充满"
        case "ac attached", "not charging", "2": return "接通电源"
        case "finishing charge": return "即将充满"
        default: return raw
        }
    }
}
