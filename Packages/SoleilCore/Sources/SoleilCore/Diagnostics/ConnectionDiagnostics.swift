import Darwin
import Foundation
import Network

enum DiagnosticEndpoint {
    static func normalizedHost(_ input: String) -> String? {
        var host = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if host.first == "[", host.last == "]" {
            host = String(host.dropFirst().dropLast())
        }
        if isIP(host) { return host }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        let domains = host.hasSuffix(".") ? labels.dropLast() : labels[...]
        guard host.utf8.count <= 253, !domains.isEmpty, domains.allSatisfy({ label in
            !label.isEmpty && label.utf8.count <= 63 && label.first != "-" && label.last != "-" &&
                label.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0)
                    || (97...122).contains($0) || $0 == 45 || $0 == 95 }
        }) else { return nil }
        return host
    }

    static func isIP(_ host: String) -> Bool {
        !host.utf8.contains(0) && (IPv4Address(parsing: host) != nil || IPv6Address(host) != nil)
    }
}

public struct ConnectionDiagnosticStep: Identifiable, Equatable, Sendable {
    public enum ID: String, CaseIterable, Sendable {
        case localNetwork, dns, route, port, sshLogin, forwardedRDP, certificate

        public var title: String {
            switch self {
            case .localNetwork: "本机网络"
            case .dns: "名称解析"
            case .route: "当前路线"
            case .port: "端口"
            case .sshLogin: "SSH 登录"
            case .forwardedRDP: "隧道内的 RDP"
            case .certificate: "服务端证书"
            }
        }
    }
    public enum Status: Equatable, Sendable {
        case passed, failed, skipped
    }
    public let id: ID
    public let status: Status
    public let elapsedMilliseconds: Int
    public let detail: String
    public let suggestion: String?
    public var localNetworkDenied: Bool { id == .localNetwork && detail == "没有本地网络权限。" }
}

public enum ConnectionDiagnostics {
    struct LocalPath: Sendable {
        var available: Bool
        var interface: String?
    }

    struct Services: Sendable {
        var local: @Sendable () async -> LocalPath?
        var resolve: @Sendable (String) async -> [String]
        /// `rdp`: wait for the RDP server's reply (`RDPProbe`), not just the TCP connect.
        var probe: @Sendable (String, Int, _ rdp: Bool) async -> ProbeResult
        var ssh: @Sendable ([String]) async -> DiagnosticProcess.Output?

        static let system = Self(local: ConnectionDiagnostics.localPath,
                                 resolve: { await ConnectionDiagnostics.addresses($0) },
                                 probe: { host, port, rdp in
                                     rdp ? await RDPProbe.probe(host: host, port: port, timeout: .seconds(2))
                                         : await TCPProbe.probe(host: host, port: port, timeout: .seconds(2))
                                 },
                                 ssh: { await DiagnosticProcess.run(URL(fileURLWithPath: SSHTunnelCommand.executablePath),
                                                                    $0, timeout: .seconds(5), keepSSHAgent: true) })
    }

    /// Runs only after a user selects this profile's diagnosis action.
    public static func run(profile: ConnectionProfile, controlPath: String? = nil,
                           onStep: @escaping @Sendable (ConnectionDiagnosticStep) async -> Void) async {
        await run(profile: profile, controlPath: controlPath, services: .system, onStep: onStep)
    }

    static func run(profile: ConnectionProfile, controlPath: String?, services: Services,
                    onStep: @escaping @Sendable (ConnectionDiagnosticStep) async -> Void) async {
        func report(_ id: ConnectionDiagnosticStep.ID, _ status: ConnectionDiagnosticStep.Status,
                    _ detail: String, _ start: ContinuousClock.Instant = .now,
                    _ suggestion: String? = nil) async {
            guard !Task.isCancelled else { return }
            let duration = start.duration(to: .now).components
            let elapsed = Int(duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000)
            await onStep(ConnectionDiagnosticStep(id: id, status: status, elapsedMilliseconds: elapsed,
                                                   detail: detail, suggestion: suggestion))
        }

        let localStart = ContinuousClock.now
        let local = await services.local()
        if let local {
            let interface = local.interface.map { "（\($0)）" } ?? ""
            await report(.localNetwork, local.available ? .passed : .failed,
                         local.available ? "本机已有可用网络\(interface)。" : "本机网络不可用。",
                         localStart, local.available ? nil : "检查网线或 Wi-Fi。")
        } else {
            await report(.localNetwork, .skipped, "未获得本机网络状态。", localStart)
        }
        guard !Task.isCancelled else { return }

        let tunnel = profile.tunnel.enabled
        let jump = tunnel && !profile.tunnel.trimmedJumpHosts.isEmpty
        let endpoint = DiagnosticEndpoint.normalizedHost(tunnel ? profile.tunnel.host : profile.host)
        let port = tunnel ? profile.tunnel.port ?? 22 : profile.port
        var transportReady = false
        if jump {
            await report(.dns, .skipped, "当前路线有 SSH 跳板，目标由该路线解析。")
            await report(.route, .skipped, "SSH 跳板路线仅检查现有 SSH 会话。")
            await report(.port, .skipped, "当前路线不直连跳板后的 SSH 端口。")
        } else if let endpoint {
            let dnsStart = ContinuousClock.now
            let resolved = DiagnosticEndpoint.isIP(endpoint) ? [endpoint] : await services.resolve(endpoint)
            await report(.dns, resolved.isEmpty ? .failed : .passed,
                         resolved.isEmpty ? "在限时内未解析到地址。" : resolved.joined(separator: "、"),
                         dnsStart, resolved.isEmpty ? "核对主机名和 DNS 设置。" : nil)
            guard !Task.isCancelled else { return }
            if (1...65535).contains(port) {
                let portStart = ContinuousClock.now
                let result = await services.probe(endpoint, port, !tunnel)
                transportReady = result.isReachable
                let routeReached = transportReady || (tunnel && result == .refused)
                let route = tunnel ? "SSH 隧道入口" : "RDP 直连目标"
                // Refused: the address answered, but the port did not (for RDP this includes a
                // forwarder or proxy with nothing behind it).
                let routeDetail = transportReady ? "\(route)有回应。"
                    : result == .refused ? "\(route)的地址有回应，但\(tunnel ? "端口拒绝连接" : "没有远程桌面应答")。"
                    : "未能从本机到达\(route)。"
                await report(.route, routeReached ? .passed : .failed, routeDetail, portStart,
                             routeReached ? nil : result == .refused
                                ? "核对转发目标，并确认远程桌面服务正在运行。"
                                : "核对主机地址和网络路线。")
                if result == .localNetworkDenied {
                    await report(.localNetwork, .failed, "没有本地网络权限。", portStart,
                                 "在系统设置的“隐私与安全性 → 本地网络”中允许 Soleil。")
                }
                if let description = probeMessage(result, label: tunnel ? "SSH" : "RDP", port: port) {
                    await report(.port, transportReady ? .passed : .failed, description,
                                 portStart, transportReady ? nil : "核对端口，并确认服务正在运行。")
                }
            } else {
                await report(.route, .skipped, "端口无效，无法确认当前路线。")
                await report(.port, .failed, "端口必须在 1～65535 之间。")
            }
        } else {
            await report(.dns, .skipped, "请填写有效的主机地址。")
            await report(.route, .failed, "当前路线缺少有效主机地址。")
            await report(.port, .skipped, "缺少有效的目标地址。")
        }
        guard !Task.isCancelled else { return }

        let ssh = tunnel ? sshArguments(profile: profile, controlPath: controlPath) : nil
        let sshStart = ContinuousClock.now
        var loggedIn = false
        if let ssh, transportReady || ssh.controlMaster {
            let result = await services.ssh(ssh.login)
            loggedIn = result?.status == 0
            await report(.sshLogin, loggedIn ? .passed : .failed,
                         loggedIn ? (ssh.controlMaster ? "已验证现有 SSH 会话。" : "SSH 公钥认证及登录已通过。")
                                  : "严格校验主机密钥的非交互式 SSH 检查未通过。",
                         sshStart, loggedIn ? nil : "核对已信任的主机密钥和可用密钥。")
        } else {
            let reason: String
            if !tunnel { reason = "当前是 RDP 直连路线。" }
            else if profile.tunnel.authentication == .password && controlPath == nil { reason = "密码认证需要现有 SSH 会话。" }
            else if jump { reason = "需要当前跳板路线的 SSH ControlMaster。" }
            else if !transportReady { reason = "先确认 SSH 端口可达。" }
            else { reason = "缺少可用的密钥配置。" }
            await report(.sshLogin, .skipped, reason, sshStart)
        }
        guard !Task.isCancelled else { return }

        if loggedIn, let ssh, let args = ssh.forwardedRDP {
            let started = ContinuousClock.now
            let result = await services.ssh(args)
            let success = result?.status == 0
            if result?.status == 125 {
                await report(.forwardedRDP, .skipped, "SSH 服务器缺少用于诊断的 nc。", started)
            } else {
                await report(.forwardedRDP, success ? .passed : .failed,
                             success ? "SSH 服务器能打开配置的 RDP 端口。" : "SSH 服务器未能验证配置的 RDP 端口。",
                             started, success ? nil : "检查从 SSH 服务器看到的 RDP 地址和服务。")
            }
        } else {
            await report(.forwardedRDP, .skipped, tunnel ? "需要现有 SSH 登录和有效的 RDP 地址。" : "当前没有 SSH 隧道。")
        }
        await report(.certificate, .skipped, "TCP 检查没有取得 RDP 服务端证书。",
                     .now, "连接时通过可信渠道核对证书指纹。")
    }

    private static func probeMessage(_ result: ProbeResult, label: String, port: Int) -> String? {
        switch result {
        case .reachable(let latency) where label == "RDP": "远程桌面在端口 \(port) 应答，用时 \(latency) ms。"
        case .reachable: "\(label) 端口 \(port) 可建立 TCP 连接。"
        case .refused where label == "RDP": "端口 \(port) 拒绝连接，或连接被接受后没有远程桌面应答（端口转发或代理的另一端不通）。"
        case .refused: "\(label) 端口 \(port) 拒绝连接。"
        case .otherError where label == "RDP": "端口 \(port) 有回应，但不是远程桌面。"
        case .timedOut: "\(label) 端口 \(port) 未在限时内回应。"
        case .hostNotFound: "无法解析端口对应的主机名。"
        case .localNetworkDenied: "本地网络权限阻止了 TCP 检查。"
        case .otherError: "无法完成 TCP 检查。"
        case .cancelled: nil
        }
    }

    struct SSHChecks {
        let login: [String]
        let forwardedRDP: [String]?
        let controlMaster: Bool
    }

    static func sshArguments(profile: ConnectionProfile, controlPath: String?) -> SSHChecks? {
        let ssh = profile.tunnel
        guard ssh.enabled, let host = DiagnosticEndpoint.normalizedHost(ssh.host),
              (1...65535).contains(ssh.port ?? 22),
              ssh.trimmedUsername.isEmpty || SSHTunnelOptions.isSafeWord(ssh.trimmedUsername) else { return nil }
        var args = [
            "-F", "/dev/null", "-n", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3",
            "-o", "ConnectionAttempts=1", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
            "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "PasswordAuthentication=no",
            "-o", "KbdInteractiveAuthentication=no", "-o", "IgnoreUnknown=UseKeychain", "-o", "UseKeychain=no",
            "-o", "ControlMaster=no",
        ]
        let validPath = controlPath.flatMap { path in
            path.hasPrefix("/") && !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) ? path : nil
        }
        if let validPath {
            args += ["-S", validPath, "-o", "ProxyCommand=/usr/bin/false", "-o", "PubkeyAuthentication=no",
                     "-o", "IdentityAgent=none"]
        } else {
            guard ssh.authentication != .password, ssh.trimmedJumpHosts.isEmpty else { return nil }
            args += ["-o", "ControlPath=none", "-o", "PreferredAuthentications=publickey"]
            if ssh.authentication == .key {
                guard ssh.trimmedIdentityFile.hasPrefix("/"),
                      !ssh.trimmedIdentityFile.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
                else { return nil }
                args += ["-o", "IdentitiesOnly=yes", "-i", ssh.trimmedIdentityFile]
            }
        }
        args += ["-p", String(ssh.port ?? 22)]
        if !ssh.trimmedUsername.isEmpty { args += ["-l", ssh.trimmedUsername] }
        let login = validPath == nil ? args + ["-s", "--", host, "sftp"] : args + ["-O", "check", "--", host]
        let forward: [String]?
        if let target = DiagnosticEndpoint.normalizedHost(profile.host), (1...65535).contains(profile.port) {
            let script = "command -v nc >/dev/null 2>&1 || exit 125; exec nc -z -w 3 \(ShellWords.quote(target)) \(profile.port)"
            forward = args + ["--", host, "/bin/sh -c " + ShellWords.quote(script)]
        } else {
            forward = nil
        }
        return SSHChecks(login: login, forwardedRDP: forward, controlMaster: validPath != nil)
    }

    private static func localPath() async -> LocalPath? {
        let monitor = NWPathMonitor()
        let (stream, continuation) = AsyncStream.makeStream(of: LocalPath.self, bufferingPolicy: .bufferingOldest(1))
        monitor.pathUpdateHandler = { path in
            let name = path.availableInterfaces.first { path.usesInterfaceType($0.type) }?.name
            continuation.yield(LocalPath(available: path.status == .satisfied, interface: name))
            continuation.finish()
        }
        monitor.start(queue: DispatchQueue(label: "io.github.leoing7.soleil.diagnostic-network"))
        defer { monitor.cancel() }
        return await first(stream, timeout: .milliseconds(500))
    }

    static func addresses(_ host: String, timeout: Duration = .seconds(3)) async -> [String] {
        let (stream, continuation) = AsyncStream.makeStream(of: [String].self, bufferingPolicy: .bufferingOldest(1))
        DispatchQueue.global(qos: .utility).async {
            var hints = addrinfo()
            hints.ai_socktype = SOCK_STREAM
            hints.ai_family = AF_UNSPEC
            var list: UnsafeMutablePointer<addrinfo>?
            defer {
                if let list { freeaddrinfo(list) }
                continuation.finish()
            }
            guard getaddrinfo(host, nil, &hints, &list) == 0, let list else { return }
            var result = Set<String>()
            for address in sequence(first: list, next: { $0.pointee.ai_next }) {
                var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(address.pointee.ai_addr, address.pointee.ai_addrlen,
                               &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                    result.insert(String(decoding: host.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self))
                }
            }
            continuation.yield(Array(result.sorted().prefix(16)))
        }
        return await first(stream, timeout: timeout) ?? []
    }

    private static func first<Value: Sendable>(_ stream: AsyncStream<Value>, timeout: Duration) async -> Value? {
        await withTaskGroup(of: Value?.self) { group in
            group.addTask {
                var values = stream.makeAsyncIterator()
                return await values.next()
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                return nil
            }
            let value = await group.next() ?? nil
            group.cancelAll()
            return value
        }
    }
}
