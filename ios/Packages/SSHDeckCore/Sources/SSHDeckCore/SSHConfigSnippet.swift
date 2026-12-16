import Foundation
import Network

public struct SSHConfigSnippet: Sendable {
    public struct Preview: Encodable, Sendable {
        public let token, text: String
        public let hosts, tunnels, ignored: Int
    }
    public struct Export: Encodable, Sendable {
        public let text: String
        public let omitted: Int
    }

    public enum Failure: LocalizedError {
        case invalid, unsafe, jump, expired
        public var errorDescription: String? {
            switch self {
            case .invalid: "请检查 Host 别名、地址、用户名、转发或端口"
            case .unsafe: "片段限 64 KiB，请移除密钥、密码或控制字符"
            case .jump: "ProxyJump 须引用片段内的主机别名且不能循环"
            case .expired: "预览已失效，请重新粘贴"
            }
        }
    }

    var hosts: [HostProfile] = []
    var tunnels: [TunnelProfile] = []
    var ignored = 0

    private static func alias(_ name: String) -> Bool {
        name.wholeMatch(of: /[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}/) != nil
    }
    private static func address(_ value: String) throws -> String {
        guard value.wholeMatch(of: /[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}/) != nil ||
                (value.wholeMatch(of: /[a-fA-F0-9:.]+/) != nil && IPv6Address(value) != nil) else { throw Failure.invalid }
        return value
    }
    private static func user(_ value: String) throws -> String {
        guard value.wholeMatch(of: /[A-Za-z0-9_][A-Za-z0-9_.@\\$-]{0,99}/) != nil, !value.hasSuffix("\\")
        else { throw Failure.invalid }
        return value
    }
    private static func port(_ value: String, minimum: Int = 1) throws -> Int {
        guard value.wholeMatch(of: /[0-9]{1,5}/) != nil, let port = Int(value),
              (minimum...65535).contains(port) else { throw Failure.invalid }
        return port
    }

    private static func forward(_ host: HostProfile, _ args: [String], remote: Bool) throws -> TunnelProfile {
        guard args.count == 2, let bind = args[0].wholeMatch(of: /(?:(localhost|127\.0\.0\.1|\*):)?([0-9]+)/),
              remote || bind.1 != "*", let dst = args[1].wholeMatch(of: /(?:\[([a-fA-F0-9:.]+)\]|([^:]+)):([0-9]+)/)
        else { throw Failure.invalid }
        let local = try port(String(bind.2), minimum: remote ? 0 : 1024)
        let target = try address(String(dst.1 ?? dst.2 ?? ""))
        return TunnelProfile(name: "\(host.title) · \(local)", hostId: host.id, type: remote ? "remote" : "local",
                             bindHost: bind.1 == "*" ? "*" : (remote ? "localhost" : "127.0.0.1"), bindPort: local,
                             destHost: target, destPort: try port(String(dst.3)))
    }

    private static func check(_ text: String) throws {
        guard text.utf8.count <= 65536,
              !text.contains(/(?i)private[ -]?key/),
              !text.contains(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u{2028}\u{2029}]/) else { throw Failure.unsafe }
    }

    public init(_ source: String) throws {
        let text = source.replacingOccurrences(of: "\r\n", with: "\n")
        guard source.utf8.count <= 65536 else { throw Failure.unsafe }
        try Self.check(text)
        var group: [Int] = [], seen: Set<String> = []
        var aliases: [String: String] = [:], jumps: [Int: String] = [:]
        for line in text.split(separator: "\n") {
            let raw = String(line.prefix { $0 != "#" }).trimmingCharacters(in: .whitespaces)
            guard !raw.isEmpty else { continue }
            let pieces = raw.split(maxSplits: 1, whereSeparator: { $0.isWhitespace || $0 == "=" })
            guard let first = pieces.first else { ignored += 1; continue }
            let key = first.lowercased()
            let rest = (pieces.count == 2 ? pieces[1] : "").drop(while: { $0 == "=" || $0.isWhitespace })
            let args = rest.split(whereSeparator: \.isWhitespace).map(String.init)
            if ["password", "passphrase", "proxypass"].contains(key) { throw Failure.unsafe }
            if key == "host" {
                guard !args.isEmpty else { throw Failure.invalid }
                group = []
                seen = []
                for name in args {
                    if name.contains(where: { "*?!".contains($0) }) { ignored += 1; continue }
                    guard Self.alias(name), aliases[name.lowercased()] == nil, hosts.count < 500 else { throw Failure.invalid }
                    let host = HostProfile(name: name, host: name)
                    group.append(hosts.count)
                    hosts.append(host)
                    aliases[name.lowercased()] = host.id
                }
                continue
            }
            if key == "match" { group = [] }
            guard !group.isEmpty else { ignored += 1; continue }
            if key == "localforward" || key == "remoteforward" {
                guard tunnels.count + group.count <= 500 else { throw Failure.invalid }
                for index in group { tunnels.append(try Self.forward(hosts[index], args, remote: key == "remoteforward")) }
                continue
            }
            guard ["hostname", "user", "port", "proxyjump"].contains(key), seen.insert(key).inserted
            else { ignored += 1; continue }
            guard args.count == 1 else { throw Failure.invalid }
            var value = args[0]
            if value.count >= 2, value.first == "\"", value.last == "\"" { value = String(value.dropFirst().dropLast()) }
            for index in group {
                switch key {
                case "hostname":
                    let name = hosts[index].title
                    hosts[index].host = try Self.address(value.replacingOccurrences(of: "%h", with: name))
                case "user": hosts[index].username = try Self.user(value)
                case "port": hosts[index].port = try Self.port(value)
                case "proxyjump" where value.lowercased() != "none": jumps[index] = value.lowercased()
                default: break
                }
            }
        }
        guard !hosts.isEmpty else { throw Failure.invalid }
        for (index, name) in jumps {
            guard let id = aliases[name] else { throw Failure.jump }
            hosts[index].jumpHostId = id
        }
        do { try PairPayload.validateRoutes(hosts: hosts, tunnels: tunnels) }
        catch { throw Failure.jump }
    }

    static func unique(_ base: String, used: inout Set<String>) -> String {
        var name = base, count = 1
        while !used.insert(name.lowercased()).inserted {
            count += 1
            name = "\(base.prefix(92))-\(count)"
        }
        return name
    }

    public static func export(_ config: ConfigSnapshot, authenticated: Set<String> = []) throws -> Export {
        let compatible = config.tunnels.filter { !authenticated.contains($0.id) }
        let result = try export(config.hosts, compatible)
        return Export(text: result.text, omitted: result.omitted + config.tunnels.count - compatible.count)
    }

    private static func export(_ hosts: [HostProfile], _ tunnels: [TunnelProfile]) throws -> Export {
        var used: Set<String> = [], names: [String: String] = [:], lines: [String] = []
        for host in hosts {
            let base = alias(host.title) ? host.title : "host-\(names.count + 1)"
            names[host.id] = unique(base, used: &used)
        }
        var omitted = tunnels.count
        for host in hosts {
            guard let name = names[host.id] else { throw Failure.invalid }
            lines += ["Host " + name, "  HostName " + (try address(host.host)), "  Port \(try port(String(host.port ?? 22)))"]
            if let username = host.username, !username.isEmpty { lines.append("  User " + (try user(username))) }
            if let via = host.jumpHostId, !via.isEmpty {
                guard let target = names[via] else { throw Failure.jump }
                lines.append("  ProxyJump " + target)
            }
            for t in tunnels where t.hostId == host.id {
                let remote = t.type == "remote"
                guard remote || t.type == "local", (t.viaHostIds ?? []).isEmpty, (t.proxyUser ?? "").isEmpty,
                      let bind = t.bindPort, ((remote ? 0 : 1024)...65535).contains(bind),
                      let dest = t.destHost, let valid = try? address(dest), let p = t.destPort, (1...65535).contains(p)
                else { continue }
                let bindHost = t.bindHost ?? "localhost"
                let external = ["*", "0.0.0.0", "::"].contains(bindHost)
                guard ["127.0.0.1", "localhost", ""].contains(bindHost) || remote && external else { continue }
                let prefix = remote ? "RemoteForward " + (external ? "*" : "localhost") : "LocalForward 127.0.0.1"
                let endpoint = valid.contains(":") ? "[\(valid)]" : valid
                lines.append("  \(prefix):\(bind) \(endpoint):\(p)")
                omitted -= 1
            }
            lines.append("")
        }
        let text = lines.joined(separator: "\n")
        try check(text)
        return Export(text: text, omitted: omitted)
    }

    public struct Previews: Sendable {
        private var pending: (String, ContinuousClock.Instant, SSHConfigSnippet)?
        public init() {}
        public mutating func clear() { pending = nil }
        public mutating func preview(_ text: String, now: ContinuousClock.Instant = .now) throws -> Preview {
            clear()
            let data = try SSHConfigSnippet(text)
            let safe = try SSHConfigSnippet.export(data.hosts, data.tunnels)
            let token = UUID().uuidString
            pending = (token, now.advanced(by: .seconds(90)), data)
            return Preview(token: token, text: safe.text, hosts: data.hosts.count, tunnels: data.tunnels.count, ignored: data.ignored)
        }
        public mutating func consume(_ token: String, now: ContinuousClock.Instant = .now) throws -> SSHConfigSnippet {
            defer { clear() }
            guard let (key, deadline, data) = pending, deadline > now, key == token else { throw Failure.expired }
            return data
        }
    }
}
