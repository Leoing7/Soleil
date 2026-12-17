import Foundation

/// Docker / Podman on an SSH host.
public struct RemoteContainer: Equatable, Sendable, Identifiable {
    public struct Port: Equatable, Sendable, Hashable {
        /// Published on the host, when it is.
        public var hostPort: Int?
        public var containerPort: Int
        public var proto: String
    }

    public var id: String
    public var name: String
    public var image: String
    public var state: String
    public var status: String
    public var ports: [Port]
    public var addresses: [String]

    public var shortID: String { String(id.prefix(12)) }
    public var isRunning: Bool { state == "running" }
}

public struct ContainerList: Equatable, Sendable {
    public enum Availability: Equatable, Sendable {
        case ready
        /// Neither docker nor podman is installed.
        case none
        /// Installed, but this user may not use it (and `sudo -n` did not help).
        case denied
    }

    public var availability: Availability
    /// `docker`, `podman`, or with `sudo -n` in front.
    public var runtime: String
    public var containers: [RemoteContainer]

    public var usesSudo: Bool { runtime.hasPrefix("sudo ") }
}

public enum ContainerScript {
    public static let marker = "SOLEIL-CTR-V1"
    public static let runner = HostMonitorScript.posixRunner

    static let detect = #"""
    export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH
    if command -v docker >/dev/null 2>&1; then rt=docker; elif command -v podman >/dev/null 2>&1; then rt=podman; else echo "SOLEIL-CTR-V1 none"; exit 0; fi
    if $rt ps -q >/dev/null 2>&1; then run=$rt; elif sudo -n $rt ps -q >/dev/null 2>&1; then run="sudo -n $rt"; else echo "SOLEIL-CTR-V1 denied $rt"; exit 0; fi
    """#

    /// stdin for `runner`.
    public static let list = detect + "\n" + #"""
    echo "SOLEIL-CTR-V1 ready $run"
    $run ps -a --no-trunc --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Ports}}'
    ids=$($run ps -q --no-trunc)
    [ -n "$ids" ] && $run inspect --format 'addr	{{.Id}}	{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' $ids
    exit 0
    """#

    public enum Action: String, Sendable {
        case start, stop, restart
        public var title: String {
            switch self {
            case .start: "启动"
            case .stop: "停止"
            case .restart: "重启"
            }
        }
    }

    /// Only IDs and names Docker itself would give.
    public static func isSafeReference(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 128, let first = value.first, first.isLetter || first.isNumber else { return false }
        return value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "_.-".contains($0)) }
    }

    /// stdin for `runner`; nil for an unsafe reference.
    public static func action(_ action: Action, container: String) -> String? {
        guard isSafeReference(container) else { return nil }
        return detect + "\n$run \(action.rawValue) \(container)\n"
    }

    public static func logs(container: String, lines: Int = 500) -> String? {
        guard isSafeReference(container) else { return nil }
        return detect + "\n$run logs --tail \(max(1, min(lines, 5000))) --timestamps \(container) 2>&1\n"
    }

    /// The SSH terminal's remote command for a shell inside the container.
    public static func execCommand(runtime: String, container: String) -> String? {
        guard isSafeReference(container), ["docker", "podman", "sudo -n docker", "sudo -n podman"].contains(runtime) else { return nil }
        // An interactive terminal may ask for the sudo password, so no -n there.
        let tool = runtime.replacingOccurrences(of: "sudo -n ", with: "sudo ")
        let script = "exec \(tool) exec -it \(container) sh -c \"command -v bash >/dev/null 2>&1 && exec bash || exec sh\""
        return "/bin/sh -c " + ShellWords.quote(script)
    }

    public static func parse(_ text: String) -> ContainerList? {
        let lines = text.split(whereSeparator: \.isNewline).map(String.init)
        guard let head = lines.first(where: { $0.hasPrefix(marker + " ") }) else { return nil }
        let words = head.dropFirst(marker.count + 1).split(separator: " ", maxSplits: 1).map(String.init)
        switch words.first {
        case "none": return ContainerList(availability: .none, runtime: "", containers: [])
        case "denied": return ContainerList(availability: .denied, runtime: words.count > 1 ? words[1] : "", containers: [])
        case "ready": break
        default: return nil
        }
        var list = ContainerList(availability: .ready, runtime: words.count > 1 ? words[1] : "docker", containers: [])
        var addresses: [String: [String]] = [:]
        for line in lines {
            let f = line.components(separatedBy: "\t")
            if f.first == "addr", f.count >= 3 {
                addresses[f[1]] = f[2].split(separator: " ").map(String.init)
            } else if f.count >= 6, f[0].count >= 12, f[0].allSatisfy(\.isHexDigit) {
                list.containers.append(RemoteContainer(id: f[0], name: f[1], image: f[2], state: f[3].lowercased(),
                                                       status: f[4], ports: parsePorts(f[5]), addresses: []))
            }
        }
        for index in list.containers.indices { list.containers[index].addresses = addresses[list.containers[index].id] ?? [] }
        return list
    }

    /// "0.0.0.0:8080->80/tcp, :::8080->80/tcp, 443/tcp" → published 8080→80 and unpublished 443.
    public static func parsePorts(_ text: String) -> [RemoteContainer.Port] {
        var result: [RemoteContainer.Port] = []
        for item in text.split(separator: ",").map({ $0.trimmingCharacters(in: .whitespaces) }) where !item.isEmpty {
            let sides = item.components(separatedBy: "->")
            let inner = sides.last ?? ""
            let parts = inner.split(separator: "/")
            guard let containerPort = parts.first.flatMap({ Int($0.split(separator: "-").first ?? "") }) else { continue }
            let proto = parts.count > 1 ? String(parts[1]) : "tcp"
            var hostPort: Int?
            if sides.count == 2, let colon = sides[0].lastIndex(of: ":") {
                hostPort = Int(sides[0][sides[0].index(after: colon)...].split(separator: "-").first ?? "")
            }
            let port = RemoteContainer.Port(hostPort: hostPort, containerPort: containerPort, proto: proto)
            if !result.contains(port) { result.append(port) }
        }
        return result
    }
}
