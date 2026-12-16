import Foundation

public struct MonitorSample: Codable, Equatable, Sendable {
    public struct CPU: Codable, Equatable, Sendable {
        public let total: Double?
        public let cores: [Double?]
    }
    public struct Memory: Codable, Equatable, Sendable {
        public let total: UInt64
        public let used: UInt64
        public let avail: UInt64
    }
    public struct Disk: Codable, Equatable, Sendable {
        public let mount: String
        public let total: UInt64
        public let used: UInt64
        public let avail: UInt64
        public let pct: Double
    }
    public struct GPU: Codable, Equatable, Sendable {
        public let index: Int
        public let name: String
        public let util: Double?
        public let memUsed: Double?
        public let memTotal: Double?
    }
    public let t: Int64?
    public let cpu: CPU?
    public let mem: Memory?
    public let disks: [Disk]
    public let load: [Double]
    public let gpus: [GPU]

    public static func parse(_ output: String) throws -> MonitorSample {
        guard output.utf8.count <= 512 * 1024 else { throw MonitorError.invalidSample }
        var sections: [String: [Substring]] = [:]
        var current: String?
        var timestamp: Int64?
        var ended = false
        for line in output.split(whereSeparator: \.isNewline) {
            if line.hasPrefix("@@") {
                let marker = line.dropFirst(2).split(separator: " ", maxSplits: 1)
                guard let name = marker.first else { continue }
                if name == "S" {
                    sections.removeAll(keepingCapacity: true)
                    timestamp = marker.count == 2 ? Int64(marker[1]) : nil
                }
                if name == "E" { ended = true; break }
                current = String(name)
            } else if let current { sections[current, default: []].append(line) }
        }
        guard ended, sections["stat"] != nil || sections["mcpu"] != nil || sections["mem"] != nil
            || sections["mmem"] != nil else { throw MonitorError.invalidSample }
        let cpu: CPU?
        if let mac = sections["mcpu"]?.first,
           let match = mac.firstMatch(of: /([0-9.]+)% idle/), let idle = Double(match.1), idle.isFinite {
            cpu = CPU(total: max(0, min(100, 100 - idle)), cores: [])
        } else {
            let before = counters(sections["stat0"] ?? [])
            let after = counters(sections["stat"] ?? [])
            let usage = after.map { entry -> Double? in
                guard let base = before.first(where: { $0.name == entry.name }), entry.total > base.total,
                      entry.idle >= base.idle else { return nil }
                let fraction = 1 - (entry.idle - base.idle) / (entry.total - base.total)
                return max(0, min(100, fraction * 100))
            }
            cpu = usage.isEmpty ? nil : CPU(total: usage[0], cores: Array(usage.dropFirst()))
        }
        let memory = linuxMemory(sections["mem"] ?? []) ?? macMemory(sections["mmem"] ?? [])
        let load = (sections["load"]?.first?.split(whereSeparator: \.isWhitespace) ?? []).prefix(3)
            .compactMap { Double($0) }.filter(\.isFinite)
        return MonitorSample(t: timestamp, cpu: cpu, mem: memory, disks: disks(sections["df"] ?? []),
                             load: load, gpus: gpus(sections["gpu"] ?? []))
    }

    private static func counters(_ lines: [Substring]) -> [(name: Substring, total: Double, idle: Double)] {
        lines.prefix(4096).compactMap { line in
            let parts = line.split(whereSeparator: \.isWhitespace)
            guard let name = parts.first, name.hasPrefix("cpu"), parts.count >= 5 else { return nil }
            let count = parts.dropFirst().prefix(8)
            let values = count.compactMap { Double($0) }
            guard values.count == count.count, values.allSatisfy({ $0.isFinite && $0 >= 0 }) else { return nil }
            return (name, values.reduce(0, +), values[3] + (values.count > 4 ? values[4] : 0))
        }
    }

    private static func linuxMemory(_ lines: [Substring]) -> Memory? {
        var fields: [Substring: UInt64] = [:]
        for line in lines {
            let parts = line.split(whereSeparator: \.isWhitespace)
            if parts.count >= 2, let kb = UInt64(parts[1]), kb <= UInt64.max / 1024 { fields[parts[0]] = kb * 1024 }
        }
        guard let total = fields["MemTotal:"], total > 0 else { return nil }
        let free = ["MemFree:", "Buffers:", "Cached:"].map { min(total, fields[$0] ?? 0) }
            .reduce(0) { sum, value in sum + min(total - sum, value) }
        let available = min(total, fields["MemAvailable:"] ?? free)
        return Memory(total: total, used: total - available, avail: available)
    }

    private static func macMemory(_ lines: [Substring]) -> Memory? {
        guard lines.count >= 3, let total = UInt64(lines[0]), let page = UInt64(lines[1]), page > 0, total > 0 else { return nil }
        var memory: UInt64 = 0
        for line in lines.dropFirst(2) {
            if let match = line.wholeMatch(of: /"?(Pages active|Pages wired down|Pages occupied by compressor)"?:\s*(\d+)\./),
               let count = UInt64(match.2) {
                memory += min((total - memory) / page, count) * page
            }
        }
        return Memory(total: total, used: memory, avail: total - memory)
    }

    private static func disks(_ lines: [Substring]) -> [Disk] {
        lines.dropFirst().prefix(200).compactMap { line in
            guard let row = line.wholeMatch(of: /\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)/),
                  let total = UInt64(row.1), let used = UInt64(row.2), let avail = UInt64(row.3),
                  [total, used, avail].allSatisfy({ $0 <= UInt64.max / 1024 }),
                  let pct = Double(row.4), pct.isFinite else { return nil }
            return Disk(mount: String(row.5.prefix(256)), total: total * 1024, used: used * 1024, avail: avail * 1024, pct: pct)
        }
    }

    private static func gpus(_ lines: [Substring]) -> [GPU] {
        lines.prefix(64).compactMap { line in
            let fields = line.split(separator: ",", omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces) }
            guard fields.count == 5, let index = Int(fields[0]) else { return nil }
            let values = fields[2...].map { value -> Double? in
                guard let n = Double(value), n.isFinite, n >= 0 else { return nil }
                return n
            }
            return GPU(index: index, name: String(fields[1].prefix(128)), util: values[0], memUsed: values[1], memTotal: values[2])
        }
    }
}

public enum MonitorError: LocalizedError, Sendable {
    case invalidSample
    public var errorDescription: String? { "主机返回的监控采样无效" }
}

public enum ReadOnlyCommand: String, Sendable {
    case monitor = """
        # sshdeck-ios-monitor-v1
        export LC_ALL=C
        echo "@@S $(date +%s)"
        case "$(uname -s)" in
        Linux)
          echo "@@stat0"; grep '^cpu' /proc/stat
          sleep 1
          echo "@@stat"; grep '^cpu' /proc/stat
          echo "@@mem"; grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached):' /proc/meminfo
          echo "@@load"; cat /proc/loadavg
          if command -v nvidia-smi >/dev/null 2>&1; then
            echo "@@gpu"; nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits
          fi
          ;;
        Darwin)
          echo "@@mcpu"; top -l 2 -n 0 -s 1 | grep '^CPU usage' | tail -1
          echo "@@mmem"; sysctl -n hw.memsize hw.pagesize; vm_stat
          echo "@@load"; sysctl -n vm.loadavg | tr -d '{}'
          ;;
        esac
        echo "@@df"; df -kP
        echo "@@E"
        """
    case ports = """
        # sshdeck-ios-ports-v1
        if command -v ss >/dev/null 2>&1; then ss -lntu; else netstat -an; fi
        """
    case containers = """
        # sshdeck-ios-containers-v1
        if command -v docker >/dev/null 2>&1; then docker ps --format '{{json .}}'
        elif command -v podman >/dev/null 2>&1; then podman ps --format '{{json .}}'
        else exit 127; fi
        """
}
