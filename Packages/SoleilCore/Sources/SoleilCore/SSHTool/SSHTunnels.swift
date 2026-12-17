import Foundation

/// A port forward or proxy over one SSH host's shared login. Stored in
/// `ssh-tunnels.json`; the reverse proxy's password lives in the Keychain (`ssh-tunnel:<id>`).
public struct SSHTunnelDefinition: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, CaseIterable, Sendable {
        /// `-L`: a port on this Mac reaches a destination seen from the server.
        case local
        /// `-R`: a port on the server reaches a destination seen from this Mac.
        case remote
        /// `-D`: a SOCKS5 proxy on this Mac whose traffic leaves from the server.
        case socks
        /// An HTTP proxy on this Mac whose traffic leaves from the server.
        case http
        /// SOCKS5 and HTTP on one port.
        case mixed
        /// A proxy on the server (SOCKS5 and HTTP on one port) whose traffic leaves from this Mac.
        case reverseProxy

        public var title: String {
            switch self {
            case .local: "本地转发"
            case .remote: "远程转发"
            case .socks: "SOCKS 代理"
            case .http: "HTTP 代理"
            case .mixed: "混合代理"
            case .reverseProxy: "反向代理"
            }
        }

        public var flag: String {
            switch self {
            case .local: "-L"
            case .remote: "-R"
            case .socks: "-D"
            case .http: "HTTP"
            case .mixed: "SOCKS+HTTP"
            case .reverseProxy: "反向"
            }
        }

        /// Listens on the server rather than on this Mac.
        public var listensOnServer: Bool { self == .remote || self == .reverseProxy }
        public var hasTarget: Bool { self == .local || self == .remote }
        public var isProxy: Bool { self == .socks || self == .http || self == .mixed }
        public var speaksHTTP: Bool { self == .http || self == .mixed || self == .reverseProxy }
    }

    public var id: UUID
    public var name: String
    /// The user's own group ("" = 未分组); the tunnels page lists and acts on tunnels by group.
    public var group: String
    /// The SSH host alias whose login carries it.
    public var host: String
    public var kind: Kind
    /// Where it listens: on this Mac, or on the server for `-R` and the reverse proxy.
    public var bindAddress: String
    public var listenPort: Int
    /// `-L`: the destination as the server sees it. `-R`: as this Mac sees it.
    public var targetHost: String
    public var targetPort: Int
    public var autostart: Bool
    /// HTTP and mixed proxies also answer `GET /proxy.pac`.
    public var servesPAC: Bool
    /// The reverse proxy asks for the user name and password (default on).
    public var requiresAuth: Bool
    public var username: String

    public init(id: UUID = UUID(), name: String = "", group: String = "", host: String = "", kind: Kind = .local,
                bindAddress: String = "127.0.0.1", listenPort: Int = 0, targetHost: String = "127.0.0.1",
                targetPort: Int = 0, autostart: Bool = false, servesPAC: Bool = false,
                requiresAuth: Bool = true, username: String = "soleil") {
        self.id = id
        self.name = name
        self.group = group
        self.host = host
        self.kind = kind
        self.bindAddress = bindAddress
        self.listenPort = listenPort
        self.targetHost = targetHost
        self.targetPort = targetPort
        self.autostart = autostart
        self.servesPAC = servesPAC
        self.requiresAuth = requiresAuth
        self.username = username
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(UUID.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        group = try c.decodeIfPresent(String.self, forKey: .group) ?? ""
        host = try c.decode(String.self, forKey: .host)
        kind = try c.decode(Kind.self, forKey: .kind)
        bindAddress = try c.decodeIfPresent(String.self, forKey: .bindAddress) ?? "127.0.0.1"
        listenPort = try c.decode(Int.self, forKey: .listenPort)
        targetHost = try c.decodeIfPresent(String.self, forKey: .targetHost) ?? "127.0.0.1"
        targetPort = try c.decodeIfPresent(Int.self, forKey: .targetPort) ?? 0
        autostart = try c.decodeIfPresent(Bool.self, forKey: .autostart) ?? false
        servesPAC = try c.decodeIfPresent(Bool.self, forKey: .servesPAC) ?? false
        requiresAuth = try c.decodeIfPresent(Bool.self, forKey: .requiresAuth) ?? true
        username = try c.decodeIfPresent(String.self, forKey: .username) ?? "soleil"
    }

    public var displayName: String { name.isEmpty ? summary : name }

    /// "127.0.0.1:8080 → db:5432", "服务器 127.0.0.1:1080 → 本机出口".
    public var summary: String {
        let listen = "\(SSHTunnelDefinition.hostPort(bindAddress, listenPort))"
        switch kind {
        case .local: return "\(listen) → \(SSHTunnelDefinition.hostPort(targetHost, targetPort))"
        case .remote: return "服务器 \(listen) → 本机 \(SSHTunnelDefinition.hostPort(targetHost, targetPort))"
        case .socks, .http, .mixed: return "\(listen) · 从 \(host) 出去"
        case .reverseProxy: return "服务器 \(listen) · 从本机出去"
        }
    }

    public var secretAccount: String { Self.secretPrefix + id.uuidString }
    public static let secretPrefix = "ssh-tunnel:"

    /// What is wrong, in Chinese; empty when it can be started.
    public func validationIssues() -> [String] {
        var issues: [String] = []
        if !SSHConfigEntry.isWord(host) { issues.append("请选择一台 SSH 主机") }
        if !(1...65535).contains(listenPort) { issues.append("监听端口要在 1–65535 之间") }
        if !Self.isBindAddress(bindAddress) { issues.append("监听地址只能是 IP 地址、localhost 或 *") }
        if kind.hasTarget {
            if !Self.isHostName(targetHost) { issues.append("目标地址只能包含字母、数字、点、横线或 IPv6 地址") }
            if !(1...65535).contains(targetPort) { issues.append("目标端口要在 1–65535 之间") }
        }
        if kind == .reverseProxy, requiresAuth,
           username.isEmpty || !username.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) }) {
            issues.append("用户名只能包含字母、数字、点、下划线或横线")
        }
        if name.count > 80 || name.contains(where: \.isNewline) { issues.append("名称太长或含换行") }
        if group.count > SSHTunnelGroups.maximumNameLength || group.contains(where: \.isNewline) {
            issues.append("分组名太长或含换行")
        }
        return issues
    }

    // MARK: ssh arguments

    /// `ssh -O forward|cancel …` on the host's control socket.
    public static func muxArguments(controlPath: String, host: String, cancel: Bool, specs: [String]) -> [String] {
        ["-F", "/dev/null", "-o", "BatchMode=yes", "-S", controlPath, "-O", cancel ? "cancel" : "forward"]
            + specs + ["--", host]
    }

    /// The forward the login carries for this tunnel. `socketPath`: the private Unix socket the
    /// `-L` forward listens on; `localPort`: Soleil's own listener that `-R` reaches, or the
    /// internal `-D` port behind a proxy.
    public func forwardSpec(socketPath: String, localPort: Int) -> [String] {
        switch kind {
        case .local:
            return ["-L", "\(socketPath):\(Self.forwardHost(targetHost)):\(targetPort)"]
        case .remote, .reverseProxy:
            return ["-R", "\(Self.forwardHost(Self.sshBind(bindAddress))):\(listenPort):127.0.0.1:\(localPort)"]
        case .socks, .http, .mixed:
            return ["-D", "127.0.0.1:\(localPort)"]
        }
    }

    /// The PAC file the HTTP and mixed proxies serve.
    public func pacScript(port: Int) -> String {
        let address = Self.hostPort(Self.isWildcard(bindAddress) ? "127.0.0.1" : bindAddress, port)
        let proxies = kind == .mixed ? "PROXY \(address); SOCKS5 \(address)" : "PROXY \(address)"
        return """
        function FindProxyForURL(url, host) {
          if (isPlainHostName(host) || host == "localhost" || host == "127.0.0.1" || host == "::1") return "DIRECT";
          return "\(proxies)";
        }

        """
    }

    // MARK: Helpers

    public static func isWildcardBind(_ address: String) -> Bool { isWildcard(address) }
    public static func hostPortText(_ host: String, _ port: Int) -> String { hostPort(host, port) }

    static func hostPort(_ host: String, _ port: Int) -> String {
        host.contains(":") && !host.hasPrefix("[") ? "[\(host)]:\(port)" : "\(host):\(port)"
    }

    static func forwardHost(_ host: String) -> String {
        host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
    }

    static func isWildcard(_ address: String) -> Bool { ["*", "0.0.0.0", "::"].contains(address) }

    /// ssh writes "all addresses" as `*`.
    static func sshBind(_ address: String) -> String { address == "0.0.0.0" || address == "::" ? "*" : address }

    public static func isBindAddress(_ value: String) -> Bool {
        if value == "*" || value == "localhost" { return true }
        return IPAddressText.isLiteral(value)
    }

    public static func isHostName(_ value: String) -> Bool {
        if IPAddressText.isLiteral(value) { return true }
        guard !value.isEmpty, value.count <= 253, !value.hasPrefix("-") else { return false }
        return value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-" || $0 == "_") }
    }
}

enum IPAddressText {
    static func isLiteral(_ value: String) -> Bool {
        var v4 = in_addr(), v6 = in6_addr()
        return inet_pton(AF_INET, value, &v4) == 1 || inet_pton(AF_INET6, value, &v6) == 1
    }
}

/// Hourly byte totals per tunnel, kept 31 days (`ssh-tunnel-traffic.json`).
public struct SSHTunnelTraffic: Codable, Equatable, Sendable {
    /// Tunnel ID → hour (seconds since 1970 / 3600) → bytes both ways.
    public var hours: [UUID: [Int: Int64]] = [:]

    public init() {}

    public static func hour(of date: Date) -> Int { Int(date.timeIntervalSince1970 / 3600) }

    public mutating func add(_ bytes: Int64, to id: UUID, at date: Date = Date()) {
        guard bytes > 0 else { return }
        hours[id, default: [:]][Self.hour(of: date), default: 0] += bytes
    }

    /// Bytes in the last `hours` hours, the current hour included.
    public func total(_ id: UUID, lastHours count: Int, now: Date = Date()) -> Int64 {
        let current = Self.hour(of: now)
        return (hours[id] ?? [:]).reduce(0) { sum, item in
            item.key > current - count && item.key <= current ? sum + item.value : sum
        }
    }

    public mutating func prune(now: Date = Date(), keeping ids: Set<UUID>) {
        let oldest = Self.hour(of: now) - 31 * 24
        hours = hours.filter { ids.contains($0.key) }.mapValues { $0.filter { $0.key > oldest } }
    }
}

/// Reconnect delays after a tunnel's login is lost: 1, 2, 5, 10, 20, 30, then 60 s.
public enum SSHTunnelBackoff {
    public static let delays: [Int] = [1, 2, 5, 10, 20, 30, 60]
    public static func delay(attempt: Int) -> Int { delays[min(max(attempt, 0), delays.count - 1)] }
}

/// A random proxy password: 20 letters and digits.
public enum ProxyPassword {
    public static func generate() -> String {
        let alphabet = Array("ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789")
        var generator = SystemRandomNumberGenerator()
        return String((0..<20).map { _ in alphabet[Int.random(in: 0..<alphabet.count, using: &generator)] })
    }
}

/// A loopback TCP port nobody listens on right now (for ssh's internal `-D`).
public enum FreeLocalPort {
    public static func find() -> Int? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        address.sin_port = 0
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard bound == 0 else { return nil }
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let named = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &length) }
        }
        guard named == 0 else { return nil }
        return Int(UInt16(bigEndian: address.sin_port))
    }
}
