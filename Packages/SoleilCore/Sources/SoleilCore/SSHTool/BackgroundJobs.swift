import Foundation

/// A command left running on a host after Soleil disconnects (nohup, own session).
/// Each job lives in `~/.soleil/jobs/<id>/` on the host: `cmd`, `run.sh`, `out.log`, `pid`,
/// `started`, and once it ends `exit` and `ended` (or `stopped` when the user stopped it).
public struct RemoteJob: Identifiable, Hashable, Sendable {
    public enum State: String, Sendable {
        case running, done, stopped
        /// Not running and no exit status: the host restarted or the process was killed.
        case lost
    }

    public let id: String
    public var state: State
    public var pid: Int
    public var started: Date?
    public var ended: Date?
    public var exitStatus: Int?
    public var outputSize: Int
    /// The command's first line (at most 300 bytes).
    public var title: String

    public init(id: String, state: State, pid: Int, started: Date?, ended: Date?, exitStatus: Int?,
                outputSize: Int, title: String) {
        self.id = id
        self.state = state
        self.pid = pid
        self.started = started
        self.ended = ended
        self.exitStatus = exitStatus
        self.outputSize = outputSize
        self.title = title
    }

    public var succeeded: Bool { state == .done && exitStatus == 0 }
}

/// POSIX scripts for `HostMonitorScript.posixRunner` (the script arrives on stdin, so values are
/// quoted with `ShellWords.quote` for `/bin/sh`, never for the login shell).
public enum JobScript {
    public static let runner = HostMonitorScript.posixRunner
    public static let listMarker = "SOLEIL-JOBS-V1"
    static let folder = "\"$HOME/.soleil/jobs\""

    /// 12 lowercase hex characters.
    public static func newID() -> String {
        String(UUID().uuidString.lowercased().filter { $0 != "-" }.prefix(12))
    }

    public static func isValidID(_ id: String) -> Bool {
        (1...32).contains(id.count) && id.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) }
    }

    /// Starts `command` with `sh` in the home folder, detached from the SSH session.
    public static func start(id: String, command: String) -> String? {
        guard isValidID(id), !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              command.utf8.count <= 64 * 1024 else { return nil }
        return """
        umask 077
        d=\(folder)/\(id)
        mkdir -p "$d" || exit 3
        printf '%s\\n' \(ShellWords.quote(command)) > "$d/cmd"
        cat > "$d/run.sh" <<'SOLEILEOF'
        d=$(dirname "$0")
        cd "$HOME" 2>/dev/null
        sh "$d/cmd"
        echo $? > "$d/exit"
        date +%s > "$d/ended"
        SOLEILEOF
        date +%s > "$d/started"
        if command -v setsid >/dev/null 2>&1; then
          nohup setsid sh "$d/run.sh" > "$d/out.log" 2>&1 < /dev/null &
        elif command -v perl >/dev/null 2>&1; then
          nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh "$d/run.sh" > "$d/out.log" 2>&1 < /dev/null &
        else
          nohup sh "$d/run.sh" > "$d/out.log" 2>&1 < /dev/null &
        fi
        echo $! > "$d/pid"
        echo "SOLEIL-JOB-STARTED $!"
        """
    }

    /// One `SOLEIL-JOB` line per job after the marker, newest first.
    public static let list = """
    echo \(listMarker)
    root=\(folder)
    [ -d "$root" ] || exit 0
    for d in $(ls -t "$root" 2>/dev/null); do
      d="$root/$d"
      [ -f "$d/cmd" ] || continue
      id=$(basename "$d")
      pid=$(cat "$d/pid" 2>/dev/null)
      st=$(cat "$d/started" 2>/dev/null)
      en=$(cat "$d/ended" 2>/dev/null)
      ex=$(cat "$d/exit" 2>/dev/null)
      if [ -f "$d/stopped" ]; then state=stopped
      elif [ -n "$ex" ]; then state=done
      elif [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then state=running
      else state=lost; fi
      size=$(wc -c < "$d/out.log" 2>/dev/null | tr -d ' ')
      name=$(head -c 300 "$d/cmd" | head -n 1)
      printf 'SOLEIL-JOB %s %s %s %s %s %s %s %s\\n' "$id" "$state" "${pid:-0}" "${st:-0}" "${en:-0}" "${ex:--}" "${size:-0}" "$name"
    done
    """

    /// Stops the job's process group (or the process when it has none of its own).
    public static func stop(id: String) -> String? {
        guard isValidID(id) else { return nil }
        return """
        d=\(folder)/\(id)
        [ -f "$d/cmd" ] || { echo SOLEIL-JOB-MISSING; exit 4; }
        [ -f "$d/exit" ] && { echo SOLEIL-JOB-ENDED; exit 0; }
        pid=$(cat "$d/pid" 2>/dev/null)
        [ -n "$pid" ] || exit 4
        touch "$d/stopped"
        kill -TERM -"$pid" 2>/dev/null || { pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; }
        sleep 2
        if kill -0 "$pid" 2>/dev/null; then
          kill -KILL -"$pid" 2>/dev/null || { pkill -KILL -P "$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; }
        fi
        date +%s > "$d/ended"
        echo SOLEIL-JOB-STOPPED
        """
    }

    /// Deletes a job that is not running.
    public static func remove(id: String) -> String? {
        guard isValidID(id) else { return nil }
        return """
        d=\(folder)/\(id)
        [ -d "$d" ] || exit 0
        pid=$(cat "$d/pid" 2>/dev/null)
        if [ ! -f "$d/exit" ] && [ ! -f "$d/stopped" ] && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
          echo SOLEIL-JOB-RUNNING; exit 5
        fi
        rm -rf "$d"
        """
    }

    /// The last `lines` lines of the job's output.
    public static func output(id: String, lines: Int) -> String? {
        guard isValidID(id) else { return nil }
        return "tail -n \(max(1, min(lines, 20_000))) \(folder)/\(id)/out.log 2>/dev/null\n"
    }

    /// The remote path of a job's output, for the log window (`~` is the host's home).
    public static func outputPath(id: String) -> String { "~/.soleil/jobs/\(id)/out.log" }

    public static func parseList(_ text: String) -> [RemoteJob]? {
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)[...]
        while let first = lines.first, first != listMarker { lines = lines.dropFirst() }
        guard lines.first == listMarker else { return nil }
        var jobs: [RemoteJob] = []
        for line in lines.dropFirst() where line.hasPrefix("SOLEIL-JOB ") {
            let parts = line.split(separator: " ", maxSplits: 8, omittingEmptySubsequences: false).map(String.init)
            guard parts.count >= 8, isValidID(parts[1]), let state = RemoteJob.State(rawValue: parts[2]) else { continue }
            func date(_ text: String) -> Date? {
                guard let seconds = Double(text.trimmingCharacters(in: .whitespaces)), seconds > 0 else { return nil }
                return Date(timeIntervalSince1970: seconds)
            }
            jobs.append(RemoteJob(id: parts[1], state: state, pid: Int(parts[3]) ?? 0,
                                  started: date(parts[4]), ended: date(parts[5]),
                                  exitStatus: Int(parts[6].trimmingCharacters(in: .whitespaces)),
                                  outputSize: Int(parts[7]) ?? 0,
                                  title: parts.count > 8 ? parts[8] : ""))
        }
        return jobs
    }
}

/// `tail -F` of a remote file for the log window, as a `RemoteLineStream` script. The path
/// travels as Base64 so the script holds no quotes the login shell could read.
public enum LogTailScript {
    /// `~/…` is resolved against the host's home; other paths must be absolute.
    public static func follow(path: String, lines: Int = 200) -> RemoteScript? {
        guard !path.isEmpty, path.utf8.count <= 4096, !path.contains("\n"), !path.contains("\0"),
              path.hasPrefix("/") || path.hasPrefix("~/") else { return nil }
        let encoded = Data(path.utf8).base64EncodedString()
        let count = max(0, min(lines, 5000))
        return .posix("""
        p=$(echo \(encoded) | base64 -d 2>/dev/null || echo \(encoded) | base64 -D); \
        case "$p" in "~/"*) p="$HOME/${p#??}";; esac; \
        exec tail -n \(count) -F "$p" 2>&1
        """)
    }
}
