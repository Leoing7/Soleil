import Foundation

/// One reading of a host: CPU, memory, disks, network counters, GPUs with the
/// processes on them, and the busiest processes.
public struct HostSnapshot: Equatable, Sendable {
    public struct Disk: Equatable, Sendable, Identifiable {
        public var mount: String
        public var size: Int64
        public var used: Int64
        public var id: String { mount }
        public var fraction: Double { size > 0 ? Double(used) / Double(size) : 0 }
    }

    public struct Interface: Equatable, Sendable {
        public var name: String
        public var received: Int64
        public var sent: Int64
    }

    public struct GPU: Equatable, Sendable, Identifiable {
        public var index: Int
        public var uuid: String
        public var name: String
        public var utilization: Double?
        /// MiB.
        public var memoryUsed: Double?
        public var memoryTotal: Double?
        public var temperature: Double?
        public var power: Double?
        public var id: Int { index }
    }

    public struct GPUProcess: Equatable, Sendable, Identifiable {
        public var gpuUUID: String
        public var pid: Int
        /// MiB.
        public var memory: Double?
        public var user: String
        /// Short container ID from the process's cgroup (Docker / Podman), when it runs in one.
        public var container: String
        public var command: String
        public var id: String { "\(gpuUUID)-\(pid)" }
    }

    public struct Process: Equatable, Sendable, Identifiable {
        public var pid: Int
        public var cpu: Double
        public var memory: Int64
        public var user: String
        public var command: String
        public var id: Int { pid }
    }

    public var system = ""
    public var kernel = ""
    public var hostname = ""
    public var uptime: Int?
    public var cpuCount: Int?
    public var cpuModel = ""
    /// Busy percent when the host says it directly (macOS, Windows).
    public var cpuPercent: Double?
    /// Linux `/proc/stat` jiffies: all and idle.
    public var cpuTotal: UInt64?
    public var cpuIdle: UInt64?
    public var load: [Double] = []
    public var memoryTotal: Int64?
    public var memoryUsed: Int64?
    public var swapTotal: Int64?
    public var swapUsed: Int64?
    public var disks: [Disk] = []
    public var interfaces: [Interface] = []
    public var gpus: [GPU] = []
    public var gpuProcesses: [GPUProcess] = []
    public var processes: [Process] = []

    public init() {}

    /// Busy CPU percent: said directly, or from the jiffies since `previous`.
    public func cpuUsage(since previous: HostSnapshot?) -> Double? {
        if let cpuPercent { return min(max(cpuPercent, 0), 100) }
        guard let total = cpuTotal, let idle = cpuIdle, let oldTotal = previous?.cpuTotal, let oldIdle = previous?.cpuIdle,
              total > oldTotal, idle >= oldIdle, idle - oldIdle <= total - oldTotal else { return nil }
        return Double((total - oldTotal) - (idle - oldIdle)) / Double(total - oldTotal) * 100
    }

    public var receivedBytes: Int64 { interfaces.reduce(0) { $0 + $1.received } }
    public var sentBytes: Int64 { interfaces.reduce(0) { $0 + $1.sent } }
}

public enum HostMonitorScript {
    public static let marker = "SOLEIL-MON-V1"

    /// Runs whatever arrives on stdin: the script itself has no quoting limits that way.
    public static let posixRunner = RemoteScript.posix("exec /bin/sh -s")

    /// For `posixRunner`'s stdin. Tab-separated lines after the marker.
    public static let posix = #"""
    export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH
    T=$(printf '\t')
    echo SOLEIL-MON-V1
    os=$(uname -s)
    printf 'os\t%s\t%s\t%s\n' "$os" "$(uname -r)" "$(hostname 2>/dev/null || uname -n)"
    case "$os" in
    Linux)
      awk '{ printf "uptime\t%d\n", $1 }' /proc/uptime
      printf 'ncpu\t%s\n' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc)"
      awk -F: '/^model name/ { sub(/^[ \t]+/, "", $2); print "cpumodel\t" $2; exit }' /proc/cpuinfo
      awk '{ print "load\t" $1 "\t" $2 "\t" $3 }' /proc/loadavg
      awk '$1 == "cpu" { printf "cpu\t%.0f\t%.0f\n", $2+$3+$4+$5+$6+$7+$8+$9, $5+$6 }' /proc/stat
      awk '/^MemTotal:/ { t=$2 } /^MemAvailable:/ { a=$2 } /^SwapTotal:/ { st=$2 } /^SwapFree:/ { sf=$2 }
           END { printf "mem\t%.0f\t%.0f\t%.0f\t%.0f\n", t*1024, (t-a)*1024, st*1024, (st-sf)*1024 }' /proc/meminfo
      awk 'NR > 2 { gsub(/:/, " "); if ($1 != "lo") print "net\t" $1 "\t" $2 "\t" $10 }' /proc/net/dev
      ps -eo pid=,pcpu=,rss=,user=,args= --sort=-pcpu 2>/dev/null | head -n 12 |
        awk '{ c=$5; for (i=6; i<=NF; i++) c=c " " $i; printf "proc\t%s\t%s\t%.0f\t%s\t%s\n", $1, $2, $3*1024, $4, substr(c, 1, 200) }'
      ;;
    Darwin)
      boot=$(sysctl -n kern.boottime | sed 's/^{ sec = \([0-9]*\).*/\1/')
      printf 'uptime\t%s\n' "$(( $(date +%s) - boot ))"
      n=$(sysctl -n hw.ncpu); printf 'ncpu\t%s\n' "$n"
      printf 'cpumodel\t%s\n' "$(sysctl -n machdep.cpu.brand_string)"
      sysctl -n vm.loadavg | awk '{ print "load\t" $2 "\t" $3 "\t" $4 }'
      ps -A -o pcpu= | awk -v n="$n" '{ s+=$1 } END { printf "cpupct\t%.1f\n", s/n }'
      total=$(sysctl -n hw.memsize)
      vm_stat | awk -v t="$total" '/page size of/ { p=$8 } /Pages active/ { a=$3 } /Pages wired/ { w=$4 }
           /occupied by compressor/ { c=$5 } END { printf "mem\t%.0f\t%.0f\t0\t0\n", t, (a+w+c)*p }'
      netstat -ibn | awk 'NF == 11 && $3 ~ /^<Link/ && $1 !~ /^lo/ && !seen[$1]++ { print "net\t" $1 "\t" $7 "\t" $10 }'
      ps -Ao pid=,pcpu=,rss=,user=,args= -r | head -n 12 |
        awk '{ c=$5; for (i=6; i<=NF; i++) c=c " " $i; printf "proc\t%s\t%s\t%.0f\t%s\t%s\n", $1, $2, $3*1024, $4, substr(c, 1, 200) }'
      ;;
    esac
    df -kP 2>/dev/null | awk 'NR > 1 && ($1 ~ /^\/dev\// || $1 ~ /:/) && $6 !~ /^\/(System\/Volumes\/(VM|Preboot|Update|xarts|iSCPreboot|Hardware)|snap\/|boot\/efi)/ {
      m=$6; for (i=7; i<=NF; i++) m=m " " $i; if (!seen[$1]++) printf "disk\t%s\t%.0f\t%.0f\n", m, $2*1024, $3*1024 }'
    if command -v nvidia-smi >/dev/null 2>&1; then
      nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw \
        --format=csv,noheader,nounits 2>/dev/null | awk -F', *' '{ print "gpu\t" $1 "\t" $2 "\t" $3 "\t" $4 "\t" $5 "\t" $6 "\t" $7 "\t" $8 }'
      nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null |
      while IFS=', ' read -r uuid pid mem; do
        [ -n "$pid" ] || continue
        user=$(ps -o user= -p "$pid" 2>/dev/null | tr -d ' ')
        cmd=$(ps -o args= -p "$pid" 2>/dev/null | cut -c1-200)
        ctr=$(sed -n 's/.*\(docker\|libpod\|containerd\)[-/:]\([0-9a-f]\{12\}\).*/\2/p' "/proc/$pid/cgroup" 2>/dev/null | head -n 1)
        printf 'gpuproc\t%s\t%s\t%s\t%s\t%s\t%s\n' "$uuid" "$pid" "$mem" "$user" "$ctr" "$cmd"
      done
    fi
    """#

    /// For Windows OpenSSH (cmd.exe or PowerShell as the default shell).
    public static let windows = RemoteScript.powershell(RemoteScript.powershellPreamble + #"""
    $o = New-Object Collections.Generic.List[string]
    $t = "`t"
    $o.Add('SOLEIL-MON-V1')
    $os = Get-CimInstance Win32_OperatingSystem
    $o.Add("os${t}Windows$t$($os.Version)$t$env:COMPUTERNAME")
    $o.Add("uptime$t$([int]((Get-Date) - $os.LastBootUpTime).TotalSeconds)")
    $cpu = @(Get-CimInstance Win32_Processor)
    $n = ($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum
    $o.Add("ncpu$t$n")
    $o.Add("cpumodel$t$($cpu[0].Name.Trim())")
    $o.Add("cpupct$t$(($cpu | Measure-Object LoadPercentage -Average).Average)")
    $o.Add("mem$t$($os.TotalVisibleMemorySize * 1024)$t$(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) * 1024)${t}0${t}0")
    Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { $o.Add("disk$t$($_.DeviceID)$t$($_.Size)$t$($_.Size - $_.FreeSpace)") }
    Get-NetAdapterStatistics | ForEach-Object { $o.Add("net$t$($_.Name)$t$($_.ReceivedBytes)$t$($_.SentBytes)") }
    Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' } |
      Sort-Object PercentProcessorTime -Descending | Select-Object -First 12 | ForEach-Object {
        $o.Add("proc$t$($_.IDProcess)$t$([math]::Round($_.PercentProcessorTime / $n, 1))$t$($_.WorkingSetPrivate)$t$t$($_.Name -replace '#\d+$', '')") }
    if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
      nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits |
        ForEach-Object { $o.Add('gpu' + $t + (($_ -split ', *') -join $t)) }
      nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits | ForEach-Object {
        $f = $_ -split ', *'
        $p = Get-Process -Id $f[1] -ErrorAction SilentlyContinue
        $o.Add("gpuproc$t$($f[0])$t$($f[1])$t$($f[2])$t$t$t$($p.ProcessName)") }
    }
    $o -join "`n"
    """#)

    public static func parse(_ text: String) -> HostSnapshot? {
        var lines = text.split(whereSeparator: \.isNewline).map { String($0).replacingOccurrences(of: "\r", with: "") }
        guard let start = lines.firstIndex(of: marker) else { return nil }
        lines.removeFirst(start + 1)
        var snapshot = HostSnapshot()
        for line in lines {
            let f = line.components(separatedBy: "\t")
            func text(_ i: Int) -> String { i < f.count ? f[i].trimmingCharacters(in: .whitespaces) : "" }
            func number(_ i: Int) -> Double? {
                let value = Double(text(i))
                return value.flatMap { $0.isFinite ? $0 : nil }
            }
            func bytes(_ i: Int) -> Int64? { number(i).map { Int64(max(0, min($0, 9e18))) } }
            switch f[0] {
            case "os":
                snapshot.system = text(1); snapshot.kernel = text(2); snapshot.hostname = text(3)
            case "uptime": snapshot.uptime = number(1).map { Int($0) }
            case "ncpu": snapshot.cpuCount = number(1).map { Int($0) }
            case "cpumodel": snapshot.cpuModel = text(1)
            case "cpupct": snapshot.cpuPercent = number(1)
            case "load": snapshot.load = (1...3).compactMap(number)
            case "cpu":
                snapshot.cpuTotal = UInt64(text(1)); snapshot.cpuIdle = UInt64(text(2))
            case "mem":
                snapshot.memoryTotal = bytes(1); snapshot.memoryUsed = bytes(2)
                snapshot.swapTotal = bytes(3); snapshot.swapUsed = bytes(4)
            case "net":
                if let rx = bytes(2), let tx = bytes(3), !text(1).isEmpty {
                    snapshot.interfaces.append(.init(name: text(1), received: rx, sent: tx))
                }
            case "disk":
                if let size = bytes(2), let used = bytes(3), size > 0 {
                    snapshot.disks.append(.init(mount: text(1), size: size, used: used))
                }
            case "gpu":
                if let index = number(1) {
                    snapshot.gpus.append(.init(index: Int(index), uuid: text(2), name: text(3), utilization: number(4),
                                               memoryUsed: number(5), memoryTotal: number(6), temperature: number(7),
                                               power: number(8)))
                }
            case "gpuproc":
                if let pid = number(2) {
                    snapshot.gpuProcesses.append(.init(gpuUUID: text(1), pid: Int(pid), memory: number(3), user: text(4),
                                                       container: text(5), command: text(6)))
                }
            case "proc":
                if let pid = number(1), let cpu = number(2) {
                    snapshot.processes.append(.init(pid: Int(pid), cpu: cpu, memory: bytes(3) ?? 0, user: text(4),
                                                    command: text(5)))
                }
            default: continue
            }
        }
        return snapshot.system.isEmpty ? nil : snapshot
    }
}

/// `du` one level down, biggest first (disk usage analysis).
public enum DiskUsageScript {
    public struct Entry: Equatable, Sendable, Identifiable {
        public var path: String
        public var bytes: Int64
        public var id: String { path }
        public var name: String { (path as NSString).lastPathComponent }
    }

    /// stdin: the folder. Stays on its file system, at most 40 entries, 60 s.
    public static let script = RemoteScript.posix(
        "read -r dir; cd -- \"$dir\" 2>/dev/null || exit 3; pwd; command -v timeout >/dev/null 2>&1 && t=\"timeout 60\" || t=; $t du -xk -d 1 . 2>/dev/null | sort -rn | head -n 41")

    public static func parse(_ text: String) -> (folder: String, entries: [Entry])? {
        let lines = text.split(whereSeparator: \.isNewline).map(String.init)
        guard let folder = lines.first, folder.hasPrefix("/") else { return nil }
        let entries: [Entry] = lines.dropFirst().compactMap { line in
            let parts = line.split(separator: "\t", maxSplits: 1)
            guard parts.count == 2, let kib = Int64(parts[0].trimmingCharacters(in: .whitespaces)) else { return nil }
            let relative = String(parts[1])
            guard relative != "." else { return nil }
            let name = relative.hasPrefix("./") ? String(relative.dropFirst(2)) : relative
            return Entry(path: folder == "/" ? "/" + name : folder + "/" + name, bytes: kib * 1024)
        }
        return (folder, entries)
    }

    /// The total line `du` prints for the folder itself.
    public static func total(_ text: String) -> Int64? {
        text.split(whereSeparator: \.isNewline).dropFirst().compactMap { line -> Int64? in
            let parts = line.split(separator: "\t", maxSplits: 1)
            return parts.count == 2 && parts[1] == "." ? Int64(parts[0]).map { $0 * 1024 } : nil
        }.first
    }
}
