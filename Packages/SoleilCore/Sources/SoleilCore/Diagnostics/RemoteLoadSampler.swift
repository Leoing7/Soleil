import Darwin
import Foundation

public enum RemoteLoadAvailability: Equatable, Sendable {
    case disabled, noSSH, needsAuthentication, checking, available, unsupported, unavailable
}

public struct RemoteLoadReading: Equatable, Sendable {
    public let availability: RemoteLoadAvailability
    public let metrics: RemoteLoadMetrics?

    public init(_ availability: RemoteLoadAvailability, metrics: RemoteLoadMetrics? = nil) {
        self.availability = availability
        self.metrics = metrics
    }
}

/// Reads load on the explicitly configured SSH server, using one fixed command.
public actor RemoteLoadSampler {
    private enum CommandOutput { case data(Data), unsupported }
    struct Counters: Equatable, Sendable {
        var total: UInt64
        var idle: UInt64

        func usage(since previous: Counters?) -> Double? {
            guard let previous, total > previous.total, idle >= previous.idle else { return nil }
            let elapsed = total - previous.total
            let idleTime = idle - previous.idle
            guard idleTime <= elapsed else { return nil }
            return Double(elapsed - idleTime) / Double(elapsed) * 100
        }
    }

    struct Parsed: Equatable, Sendable {
        var availability: RemoteLoadAvailability
        var metrics = RemoteLoadMetrics()
        var cpu: Counters?
    }

    private var previousCPU: Counters?

    public init() {}

    public static func isValidProcessName(_ name: String) -> Bool {
        guard !name.isEmpty else { return true }
        let bytes = Array(name.utf8.prefix(65))
        func alnum(_ byte: UInt8) -> Bool {
            (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
        }
        guard bytes.count <= 64, let first = bytes.first, alnum(first) || first == 95 else { return false }
        return bytes.allSatisfy { alnum($0) || $0 == 45 || $0 == 46 || $0 == 95 }
    }

    public static func availability(for profile: ConnectionProfile, controlPath: String?) -> RemoteLoadAvailability {
        guard profile.diagnostics.collectRemoteLoad else { return .disabled }
        let ssh = profile.tunnel
        guard ssh.isConfigured else { return .noSSH }
        guard isValidProcessName(profile.diagnostics.remoteProcessName),
              SSHTunnelOptions.isSafeWord(ssh.trimmedHost), !ssh.trimmedHost.contains("@"),
              ssh.trimmedUsername.isEmpty || SSHTunnelOptions.isSafeWord(ssh.trimmedUsername),
              (1...65535).contains(ssh.port ?? 22) else { return .unavailable }
        // A usable ControlMaster may have been opened with a password. This client only reuses it.
        return RemoteCommandRunner.backgroundAccess(for: ssh, controlPath: controlPath) == nil
            ? .needsAuthentication : .checking
    }

    static func arguments(for profile: ConnectionProfile, controlPath: String?) -> [String]? {
        guard availability(for: profile, controlPath: controlPath) == .checking else { return nil }
        return RemoteCommandRunner.backgroundArguments(
            for: profile.tunnel, controlPath: controlPath,
            command: command(processName: profile.diagnostics.remoteProcessName))
    }

    public func sample(profile: ConnectionProfile, controlPath: String?) async -> RemoteLoadReading {
        guard let args = Self.arguments(for: profile, controlPath: controlPath) else {
            previousCPU = nil
            return RemoteLoadReading(Self.availability(for: profile, controlPath: controlPath))
        }
        let output = await Self.run(args)
        if case .unsupported = output {
            previousCPU = nil
            return RemoteLoadReading(.unsupported)
        }
        guard case .data(let bytes) = output, var parsed = Self.parse(String(decoding: bytes, as: UTF8.self)) else {
            previousCPU = nil
            return RemoteLoadReading(.unavailable)
        }
        guard parsed.availability == .available else {
            previousCPU = nil
            return RemoteLoadReading(parsed.availability)
        }
        parsed.metrics.cpuPercent = parsed.cpu?.usage(since: previousCPU)
        previousCPU = parsed.cpu
        return RemoteLoadReading(.available, metrics: parsed.metrics)
    }

    static func parse(_ output: String) -> Parsed? {
        let lines = output.split(whereSeparator: \.isNewline)
        guard let first = lines.first, first.hasPrefix("SOLEIL-METRICS-V1 ") else { return nil }
        let platform = first.dropFirst("SOLEIL-METRICS-V1 ".count)
        guard platform == "Darwin" || platform == "Linux" else { return Parsed(availability: .unsupported) }
        var parsed = Parsed(availability: .available)
        for line in lines.dropFirst() {
            let fields = line.split(whereSeparator: \.isWhitespace)
            guard let name = fields.first else { continue }
            let values = fields.dropFirst()
            switch name {
            case "load":
                let token = values.first(where: { $0 != "{" })
                parsed.metrics.loadAverage = token.flatMap { finite($0, upperBound: 100_000) }
            case "cpu":
                let counters = values.compactMap { UInt64($0) }
                if values.count == 2, counters.count == 2, counters[1] <= counters[0] {
                    parsed.cpu = Counters(total: counters[0], idle: counters[1])
                }
            case "memory":
                parsed.metrics.memoryPressurePercent = values.first.flatMap { finite($0, upperBound: 100) }
            case "service":
                if values.count == 2, let first = values.first, let second = values.last,
                   let cpu = finite(first, upperBound: 100_000), let kib = UInt64(second), kib <= UInt64.max / 1024 {
                    parsed.metrics.service = ProcessMetrics(cpuPercent: cpu, memoryBytes: kib * 1024)
                }
            default: continue
            }
        }
        return parsed.metrics.loadAverage != nil || parsed.cpu != nil ? parsed : nil
    }

    private static func finite(_ value: Substring, upperBound: Double) -> Double? {
        guard let number = Double(value), (0...upperBound).contains(number) else { return nil }
        return number
    }

    static func command(processName: String) -> String {
        precondition(isValidProcessName(processName))
        let statements = "service='" + processName + "'\n" + script
        return "/bin/sh -c " + ShellWords.quote(statements)
    }

    private static let script = #"""
    export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
    platform=$(uname -s)
    printf 'SOLEIL-METRICS-V1 %s\n' "$platform"
    case "$platform" in
      Darwin)
        [ -n "$service" ] || service=ProRDP
        RUBYOPT= RUBYLIB= /usr/bin/ruby --disable-gems -rfiddle -e '
          f = Fiddle::Function
          d = Fiddle::Handle::DEFAULT
          i = Fiddle::TYPE_INT
          p = Fiddle::TYPE_VOIDP
          loads = [0.0].pack("d")
          if f.new(d["getloadavg"], [p,i], i).call(loads, 1) == 1
            printf "load %.2f\n", loads.unpack("d")[0]
          end
          memory = [0].pack("i")
          length = [memory.bytesize].pack("J")
          sysctl = f.new(d["sysctlbyname"], [p,p,p,p,Fiddle::TYPE_SIZE_T], i)
          if sysctl.call("kern.memorystatus_level", memory, length, 0, 0) == 0
            puts "memory #{100 - memory.unpack("i")[0]}"
          end
          port = f.new(d["mach_host_self"], [], i).call
          cpu = [0, 0, 0, 0].pack("L4")
          count = [4].pack("L")
          if f.new(d["host_statistics"], [i,i,p,p], i).call(port, 3, cpu, count) == 0
            ticks = cpu.unpack("L4")
            puts "cpu #{ticks.inject(:+)} #{ticks[2]}"
          end
        ' || printf 'load %s\n' "$(sysctl -n vm.loadavg)" &
        counters_pid=$!
        ;;
      Linux)
        [ -n "$service" ] || service=xrdp
        awk 'FILENAME == "/proc/loadavg" { print "load", $1 }
             $1 == "cpu" { printf "cpu %.0f %.0f\n", $2+$3+$4+$5+$6+$7+$8+$9, $5+$6 }
             $1 == "MemTotal:" { total=$2 }
             $1 == "MemAvailable:" { available=$2; known=1 }
             END { if (total && known) printf "memory %.1f\n", 100*(total-available)/total }' \
             /proc/loadavg /proc/stat /proc/meminfo
        ;;
      *) exit 0 ;;
    esac
    if [ "$platform" = Darwin ] && [ "${#service}" -le 16 ]; then
        ps -A -c -o pcpu= -o rss= -o comm=
    else
        ps -A -o pcpu= -o rss= -o comm=
    fi | awk -v name="$service" '
        NF >= 3 { load=$1; res=$2; $1=$2=""; sub(/^ +/,""); sub(/^.*\//,"");
                  if ($0 == name) { seen=1; cpu+=load; rss+=res } }
        END { if (seen) printf "service %.1f %.0f\n", cpu, rss }'
    if [ -n "$counters_pid" ]; then wait "$counters_pid"; fi
    """#

    private static func run(_ args: [String]) async -> CommandOutput? {
        guard !Task.isCancelled else { return nil }
        do {
            let output = try await RemoteCommandRunner.run(arguments: args, timeout: .seconds(3), outputLimit: 8_192)
            guard !Task.isCancelled else { return nil }
            return output.succeeded ? .data(output.stdout) : .unsupported
        } catch {
            return nil
        }
    }
}
