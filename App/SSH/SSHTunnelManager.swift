import AppKit
import SoleilCore
import Observation

/// Port forwards and proxies over each SSH host's shared login. The forward itself
/// lives in the host's ControlMaster (`ssh -O forward`); Soleil's own `TunnelListener` sits in
/// front of it to count connections and bytes and to speak HTTP / SOCKS5.
@Observable @MainActor
final class SSHTunnelManager {
    enum Status: Equatable {
        case stopped
        case starting
        case running
        /// Lost (or not yet up); tries again at `retryAt`.
        case waiting(attempt: Int, retryAt: Date, reason: String)
        /// A password is needed and none can be read without asking.
        case needsLogin(String)
        case failed(String)

        var isActive: Bool {
            switch self {
            case .starting, .running, .waiting: true
            default: false
            }
        }

        var title: String {
            switch self {
            case .stopped: "已停止"
            case .starting: "正在建立"
            case .running: "运行中"
            case .waiting(let attempt, _, _): attempt == 0 ? "等待重连" : "第 \(attempt) 次重连前"
            case .needsLogin: "需要登录"
            case .failed: "失败"
            }
        }
    }

    private struct Running {
        let alias: String
        let controlPath: String
        let specs: [String]
        let listener: TunnelListener
        let connection: SSHHostConnection
        let socketPath: String?
        var countedBytes: Int64 = 0
    }

    private(set) var tunnels: [SSHTunnelDefinition] = []
    private(set) var status: [UUID: Status] = [:]
    private(set) var counters: [UUID: TunnelCounters] = [:]
    private(set) var traffic = SSHTunnelTraffic()
    var alert: String?

    let tool: SSHToolModel
    private let store = SSHToolStore<[SSHTunnelDefinition]>(name: "ssh-tunnels.json")
    private let trafficStore = SSHToolStore<SSHTunnelTraffic>(name: "ssh-tunnel-traffic.json")
    private var running: [UUID: Running] = [:]
    private var retries: [UUID: Task<Void, Never>] = [:]
    private var attempts: [UUID: Int] = [:]
    private var starting: Set<UUID> = []
    private var ticker: Task<Void, Never>?
    private var lastTrafficSave = Date()
    private var socketDirectory: URL?
    private var socketCounter = 0
    private var wakeObserver: NSObjectProtocol?

    init(tool: SSHToolModel) {
        self.tool = tool
        tunnels = store.load() ?? []
        traffic = trafficStore.load() ?? SSHTunnelTraffic()
        tool.onLoginEnded.append { [weak self] alias in self?.loginEnded(alias) }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.retryWaitingNow() }
            }
    }

    func status(_ id: UUID) -> Status { status[id] ?? .stopped }
    func tunnel(_ id: UUID) -> SSHTunnelDefinition? { tunnels.first { $0.id == id } }
    var activeCount: Int { status.values.filter { $0 == .running }.count }

    // MARK: Definitions

    /// Saves a new or edited tunnel; a running one restarts with the new settings.
    func save(_ tunnel: SSHTunnelDefinition) {
        var tunnel = tunnel
        tunnel.group = SSHTunnelGroups.normalized(tunnel.group)
        if var old = self.tunnel(tunnel.id), old.group != tunnel.group {
            old.group = tunnel.group
            if old == tunnel {  // only the group changed: keep it running
                setGroup([tunnel.id], to: tunnel.group)
                return
            }
        }
        let wasActive = status(tunnel.id).isActive
        if wasActive { stop(tunnel.id) }
        if let index = tunnels.firstIndex(where: { $0.id == tunnel.id }) { tunnels[index] = tunnel } else { tunnels.append(tunnel) }
        persist()
        updateRoutes(for: tunnel)
        if wasActive { start(tunnel.id) }
    }

    func delete(_ id: UUID) {
        stop(id)
        guard let tunnel = tunnel(id) else { return }
        tunnels.removeAll { $0.id == id }
        var gone = tunnel
        gone.kind = .remote  // routes through it stop naming it
        updateRoutes(for: gone)
        status[id] = nil
        counters[id] = nil
        traffic.hours[id] = nil
        persist()
        saveTraffic()
        if tunnel.kind == .reverseProxy {
            let store = tool.secretStore
            Task.detached(priority: .utility) { try? store.delete(account: tunnel.secretAccount) }
        }
    }

    private func persist() {
        do { try store.save(tunnels) } catch { alert = "没能保存隧道：\(error.localizedDescription)" }
    }

    // MARK: Groups

    /// The tunnels of a group ("" = 未分组).
    func members(of group: String) -> [SSHTunnelDefinition] {
        tunnels.filter { SSHTunnelGroups.normalized($0.group) == group }
    }

    /// Puts tunnels in a group ("" = 未分组). Only the label changes: running tunnels keep running.
    func setGroup(_ ids: Set<UUID>, to name: String) {
        let name = SSHTunnelGroups.normalized(name)
        var changed = false
        for index in tunnels.indices where ids.contains(tunnels[index].id) && tunnels[index].group != name {
            tunnels[index].group = name
            changed = true
        }
        if changed { persist() }
    }

    /// Renames a group; a name already in use merges the two.
    func renameGroup(_ group: String, to name: String) {
        setGroup(Set(members(of: group).map(\.id)), to: name)
    }

    func startGroup(_ group: String) {
        for tunnel in members(of: group) where !status(tunnel.id).isActive { start(tunnel.id) }
    }

    func stopGroup(_ group: String) {
        for tunnel in members(of: group) where status(tunnel.id).isActive { stop(tunnel.id) }
    }

    func setAutostart(group: String, _ on: Bool) {
        let ids = Set(members(of: group).map(\.id))
        var changed = false
        for index in tunnels.indices where ids.contains(tunnels[index].id) && tunnels[index].autostart != on {
            tunnels[index].autostart = on
            changed = true
        }
        if changed { persist() }
    }

    func deleteGroup(_ group: String) {
        for tunnel in members(of: group) { delete(tunnel.id) }
    }

    // MARK: Remote desktop routes

    /// Starts the tunnels the device's routes go through (the chosen route only, when one is
    /// fixed) and waits up to 20 s for them; nil when none needs starting.
    func ensureTunnels(for profile: ConnectionProfile) -> Task<Void, Never>? {
        let routes = profile.preferredRouteID.map { id in profile.routes.filter { $0.id == id } } ?? profile.routes
        let ids = routes.filter(\.enabled).compactMap(\.toolTunnel).filter { tunnel($0) != nil }
        let missing = ids.filter { status($0) != .running }
        guard !missing.isEmpty else { return nil }
        for id in missing where !status(id).isActive { start(id) }
        return Task {
            let deadline = Date().addingTimeInterval(20)
            while Date() < deadline {
                let states = missing.map { status($0) }
                if states.allSatisfy({ $0 == .running || !$0.isActive }) { return }
                try? await Task.sleep(for: .milliseconds(200))
                if Task.isCancelled { return }
            }
        }
    }

    /// Keeps routes that go through a tunnel pointed at its local end after the tunnel changed.
    private func updateRoutes(for tunnel: SSHTunnelDefinition) {
        let host = SSHTunnelDefinition.isWildcardBind(tunnel.bindAddress) ? "127.0.0.1" : tunnel.bindAddress
        for profile in tool.library.profiles where profile.routes.contains(where: { $0.toolTunnel == tunnel.id }) {
            var changed = profile
            for index in changed.routes.indices where changed.routes[index].toolTunnel == tunnel.id {
                if tunnel.kind == .local {
                    changed.routes[index].host = host
                    changed.routes[index].port = tunnel.listenPort
                } else {
                    changed.routes[index].toolTunnel = nil
                }
            }
            if changed != profile { tool.library.update(changed) }
        }
    }

    // MARK: Start and stop

    func toggle(_ id: UUID) {
        status(id).isActive ? stop(id) : start(id)
    }

    /// Starts every tunnel marked 开机自动建立, without asking for passwords.
    func startAutomatic() {
        for tunnel in tunnels where tunnel.autostart && !status(tunnel.id).isActive {
            start(tunnel.id, interactive: false)
        }
    }

    func start(_ id: UUID, interactive: Bool = true) {
        guard let tunnel = tunnel(id), running[id] == nil, !starting.contains(id) else { return }
        retries[id]?.cancel()
        retries[id] = nil
        let issues = tunnel.validationIssues()
        guard issues.isEmpty else { status[id] = .failed(issues.joined(separator: "；")); return }
        if tool.record(tunnel.host) == nil {
            status[id] = .failed("~/.ssh/config 里没有 \(tunnel.host)")
            return
        }
        status[id] = .starting
        starting.insert(id)
        if interactive { ActivityRecorder.shared.record(.tunnels, host: tunnel.host, "开启隧道", detail: tunnel.name) }
        Task {
            defer { starting.remove(id) }
            do {
                let entry = try await establish(tunnel, interactive: interactive)
                // Stopped or edited meanwhile.
                guard status(id) == .starting, self.tunnel(id) == tunnel else {
                    await teardown(entry)
                    return
                }
                running[id] = entry
                status[id] = .running
                attempts[id] = 0
                startTicker()
            } catch let error as SSHHostConnection.LoginError where error.title == "需要密码" {
                guard status(id) == .starting else { return }
                status[id] = .needsLogin("\(tunnel.host) 需要密码：点“启动”后输入。")
            } catch is CancellationError {
                if status(id) == .starting { status[id] = .stopped }
            } catch {
                guard status(id) == .starting else { return }
                // Started by hand: say what is wrong. Automatic starts and reconnects keep trying.
                if interactive { status[id] = .failed(error.localizedDescription) }
                else { scheduleRetry(id, reason: error.localizedDescription) }
            }
        }
    }

    func stop(_ id: UUID) {
        if let tunnel = tunnel(id), status(id).isActive {
            ActivityRecorder.shared.record(.tunnels, host: tunnel.host, "关闭隧道", detail: tunnel.name)
        }
        retries[id]?.cancel()
        retries[id] = nil
        attempts[id] = 0
        status[id] = .stopped
        if let entry = running.removeValue(forKey: id) {
            account(id, entry)
            Task { await teardown(entry) }
        }
        counters[id] = nil
        saveTraffic()
    }

    func stopAll() {
        for id in Array(Set(running.keys).union(retries.keys)) { stop(id) }
        ticker?.cancel()
        saveTraffic()
        if let socketDirectory { try? FileManager.default.removeItem(at: socketDirectory) }
    }

    private func establish(_ tunnel: SSHTunnelDefinition, interactive: Bool) async throws -> Running {
        let connection = tool.connection(tunnel.host)
        connection.retain()
        var listener: TunnelListener?
        var socketPath: String?
        do {
            let controlPath = try await connection.controlSocket(interactive: interactive)
            let specs: [String]
            switch tunnel.kind {
            case .local:
                let path = try nextSocketPath()
                socketPath = path
                try? FileManager.default.removeItem(atPath: path)
                specs = tunnel.forwardSpec(socketPath: path, localPort: 0)
                try await forward(specs, controlPath: controlPath, host: tunnel.host)
                let made = TunnelListener(host: tunnel.bindAddress, port: tunnel.listenPort, service: .pipe(.unix(path)))
                listener = made
                do {
                    _ = try await made.start()
                } catch {
                    await cancelForward(specs, controlPath: controlPath, host: tunnel.host)
                    throw error
                }
            case .remote, .reverseProxy:
                let service: TunnelListener.Service
                if tunnel.kind == .remote {
                    service = .pipe(.tcp(host: tunnel.targetHost, port: tunnel.targetPort))
                } else {
                    let credentials = tunnel.requiresAuth
                        ? ProxyCredentials(username: tunnel.username, password: try await proxyPassword(tunnel, interactive: interactive))
                        : nil
                    service = .proxy([.socks, .http], dial: .direct(), credentials: credentials, pac: nil)
                }
                let made = TunnelListener(host: "127.0.0.1", port: 0, service: service)
                listener = made
                let port = try await made.start()
                specs = tunnel.forwardSpec(socketPath: "", localPort: port)
                try await forward(specs, controlPath: controlPath, host: tunnel.host)
            case .socks, .http, .mixed:
                guard let socksPort = FreeLocalPort.find() else { throw TunnelError("找不到空闲的本机端口") }
                specs = tunnel.forwardSpec(socketPath: "", localPort: socksPort)
                try await forward(specs, controlPath: controlPath, host: tunnel.host)
                let protocols: ProxyProtocols = switch tunnel.kind {
                case .socks: .socks
                case .http: .http
                default: [.socks, .http]
                }
                let pac = tunnel.servesPAC && tunnel.kind.speaksHTTP ? tunnel.pacScript(port: tunnel.listenPort) : nil
                let made = TunnelListener(host: tunnel.bindAddress, port: tunnel.listenPort,
                                          service: .proxy(protocols, dial: .socks(.tcp(host: "127.0.0.1", port: socksPort)),
                                                          credentials: nil, pac: pac))
                listener = made
                do {
                    _ = try await made.start()
                } catch {
                    await cancelForward(specs, controlPath: controlPath, host: tunnel.host)
                    throw error
                }
            }
            guard let listener else { throw TunnelError("监听没有建立") }
            return Running(alias: tunnel.host, controlPath: controlPath, specs: specs, listener: listener,
                           connection: connection, socketPath: socketPath)
        } catch {
            listener?.stop()
            if let socketPath { try? FileManager.default.removeItem(atPath: socketPath) }
            connection.release()
            throw error
        }
    }

    private func teardown(_ entry: Running) async {
        entry.listener.stop()
        if entry.connection.controlPath == entry.controlPath {
            await cancelForward(entry.specs, controlPath: entry.controlPath, host: entry.alias)
        }
        if let path = entry.socketPath { try? FileManager.default.removeItem(atPath: path) }
        entry.connection.release()
    }

    private func forward(_ specs: [String], controlPath: String, host: String) async throws {
        let output: RemoteCommandOutput
        do {
            output = try await RemoteCommandRunner.run(
                arguments: SSHTunnelDefinition.muxArguments(controlPath: controlPath, host: host, cancel: false, specs: specs),
                timeout: .seconds(20))
        } catch {
            throw TunnelError(error.message)
        }
        guard output.succeeded else {
            let text = output.stderr.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if text.localizedCaseInsensitiveContains("remote port forwarding failed") {
                throw TunnelError("服务器上的端口已被占用或不允许监听")
            }
            throw TunnelError(text.isEmpty ? "ssh 拒绝了这个转发" : text)
        }
    }

    private func cancelForward(_ specs: [String], controlPath: String, host: String) async {
        _ = try? await RemoteCommandRunner.run(
            arguments: SSHTunnelDefinition.muxArguments(controlPath: controlPath, host: host, cancel: true, specs: specs),
            timeout: .seconds(10))
    }

    private func nextSocketPath() throws -> String {
        if socketDirectory == nil { socketDirectory = try SSHTunnel.makePrivateDirectory() }
        socketCounter += 1
        return socketDirectory!.appendingPathComponent("t\(socketCounter).sock").path
    }

    struct TunnelError: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    // MARK: Losing the login

    private func loginEnded(_ alias: String) {
        for (id, entry) in running where entry.alias == alias {
            running[id] = nil
            account(id, entry)
            entry.listener.stop()
            if let path = entry.socketPath { try? FileManager.default.removeItem(atPath: path) }
            entry.connection.release()
            counters[id] = nil
            scheduleRetry(id, reason: "\(alias) 的连接断开了")
        }
    }

    private func scheduleRetry(_ id: UUID, reason: String) {
        let attempt = (attempts[id] ?? 0) + 1
        attempts[id] = attempt
        let delay = SSHTunnelBackoff.delay(attempt: attempt - 1)
        status[id] = .waiting(attempt: attempt, retryAt: Date().addingTimeInterval(TimeInterval(delay)), reason: reason)
        retries[id]?.cancel()
        retries[id] = Task {
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, case .waiting = status(id) else { return }
            retries[id] = nil
            start(id, interactive: false)
        }
    }

    /// After sleep: try the waiting tunnels at once.
    func retryWaitingNow() {
        for (id, value) in status {
            guard case .waiting = value else { continue }
            retries[id]?.cancel()
            retries[id] = nil
            attempts[id] = 0
            start(id, interactive: false)
        }
    }

    // MARK: Numbers

    private func startTicker() {
        guard ticker == nil else { return }
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self else { return }
                self.tick()
                if self.running.isEmpty { self.ticker = nil; return }
            }
        }
    }

    private func tick() {
        for (id, entry) in running { account(id, entry) }
        if Date().timeIntervalSince(lastTrafficSave) > 60 { saveTraffic() }
    }

    /// Takes the new bytes into the history and refreshes the live numbers.
    private func account(_ id: UUID, _ entry: Running) {
        let snapshot = entry.listener.snapshot
        let bytes = snapshot.bytesIn + snapshot.bytesOut
        if bytes > entry.countedBytes {
            traffic.add(bytes - entry.countedBytes, to: id)
            running[id]?.countedBytes = bytes
        }
        if running[id] != nil { counters[id] = snapshot }
    }

    private func saveTraffic() {
        lastTrafficSave = Date()
        traffic.prune(keeping: Set(tunnels.map(\.id)))
        try? trafficStore.save(traffic)
    }

    // MARK: Reverse proxy password

    /// The reverse proxy's password from the Keychain, made and saved the first time.
    func proxyPassword(_ tunnel: SSHTunnelDefinition, interactive: Bool) async throws -> String {
        let store = tool.secretStore
        let account = tunnel.secretAccount
        let binding = "tunnel:" + tunnel.id.uuidString
        if let saved = await StartupSavedPasswords.readOnWorker({
            guard let saved = try? store.read(account: account, intent: interactive ? .userInitiated : .unattended),
                  saved.binding == binding, !saved.password.isEmpty else { return nil }
            return saved.password
        }) {
            return saved
        }
        // None yet, or not readable without asking: an existing one is never overwritten silently.
        let exists = await Task.detached { (try? store.binding(account: account)) != nil }.value
        if exists {
            throw SSHHostConnection.LoginError(title: "需要密码", detail: "钥匙串里的代理密码需要授权读取。")
        }
        let password = ProxyPassword.generate()
        let label = "Soleil 反向代理：\(tunnel.displayName)"
        try await Task.detached {
            try store.write(account: account, password: password, binding: binding, label: label)
        }.value
        return password
    }

    /// `export http_proxy=…` for the server's shell, or nil when the password cannot be read.
    func proxyExport(_ tunnel: SSHTunnelDefinition) async -> String? {
        let host = SSHTunnelDefinition.isWildcardBind(tunnel.bindAddress) ? "127.0.0.1" : tunnel.bindAddress
        let address = SSHTunnelDefinition.hostPortText(host, tunnel.listenPort)
        var auth = ""
        if tunnel.requiresAuth {
            guard let password = try? await proxyPassword(tunnel, interactive: true) else { return nil }
            auth = "\(tunnel.username):\(password)@"
        }
        let url = "http://\(auth)\(address)"
        return "export http_proxy=\(url) https_proxy=\(url) all_proxy=socks5h://\(auth)\(address)"
    }

    /// A new password for the reverse proxy; a running one restarts with it.
    func regeneratePassword(_ tunnel: SSHTunnelDefinition) {
        let store = tool.secretStore
        let password = ProxyPassword.generate()
        let wasActive = status(tunnel.id).isActive
        Task {
            do {
                try await Task.detached {
                    try store.write(account: tunnel.secretAccount, password: password, binding: "tunnel:" + tunnel.id.uuidString,
                                    label: "Soleil 反向代理：\(tunnel.displayName)")
                }.value
                if wasActive { stop(tunnel.id); start(tunnel.id) }
            } catch {
                alert = "没能把新密码存进钥匙串：\(error.localizedDescription)"
            }
        }
    }
}
