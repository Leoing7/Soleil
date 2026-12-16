import Foundation
import SSHDeckCore
import SwiftUI
import UIKit

@MainActor
final class DeckModel: ObservableObject {
    enum Sheet: String, Identifiable {
        case pair, lockSetup
        var id: String { rawValue }
    }

    struct TrustDialog: Identifiable {
        let id = UUID()
        let prompt: HostTrustPrompt
    }

    let soleil = SoleilSession()
    @Published var handoff: RdpHandoff?
    @Published var sheet: Sheet?
    @Published var trustDialog: TrustDialog?
    @Published var lite: Bool
    @Published var locked: Bool
    @Published var lockMessage: String?
    @Published var unlockedTheme: String
    @Published var temporarilyHidden = false

    let config: DeckConfiguration
    let vault: KeychainVault
    let preferences: UserDefaults
    let fixturePort: Int?
    let requestedScreen: String?
    let requestedTheme: String?
    private var trustReply: CheckedContinuation<Bool, Never>?
    private var isForeground = true
    private(set) var openForwards: [String: ForegroundForward] = [:]
    private var pendingForwards: [String: UUID] = [:]
    private var termViews: [TerminalSessionView] = []
    private var monitor: Task<Void, Never>?
    private var monitorHost: String?
    private var monitorSample: RPCValue = .null
    private let guardrail = CommandGuard()
    weak var eventSink: DeckWebBridge?

    lazy var transport = SSHTransport(configuration: config) { [weak self] prompt in
        await self?.confirmTrust(prompt) ?? false
    }
    lazy var terminals = TerminalSessions(transport: transport) { [weak self] event in
        Task { @MainActor in self?.terminalEvent(event) }
    }
    lazy var access = AppAccess(vault: vault, settings: preferences)

    init(arguments: [String] = ProcessInfo.processInfo.arguments) throws {
        #if DEBUG && targetEnvironment(simulator)
        fixturePort = Self.argument("-sshdeck-fixture-port", from: arguments).flatMap { Int($0) }.flatMap {
            (1024...65535).contains($0) ? $0 : nil
        }
        requestedScreen = fixturePort == nil ? nil : Self.argument("-sshdeck-smoke-screen", from: arguments)
        requestedTheme = fixturePort == nil ? nil : Self.argument("-sshdeck-smoke-theme", from: arguments)
        #else
        fixturePort = nil
        requestedScreen = nil
        requestedTheme = nil
        #endif

        RdpHandoff.clean()
        let storeName = fixturePort.map { "dev.sshdeck.ios.fixture.\($0)" } ?? "dev.sshdeck.ios"
        let settings = fixturePort == nil ? UserDefaults.standard : (UserDefaults(suiteName: storeName) ?? .standard)
        preferences = settings
        lite = settings.bool(forKey: "ui.lite")
        let vault = KeychainVault(service: storeName + ".credentials")
        self.vault = vault
        let support = URL.applicationSupportDirectory.appendingPathComponent(storeName, isDirectory: true)
        config = try DeckConfiguration(file: support.appendingPathComponent("config.json"), vault: vault)
        locked = settings.bool(forKey: "lockEnabled")
        unlockedTheme = Self.validTheme(requestedTheme) ?? Self.validTheme(settings.string(forKey: "theme")) ?? "system"
    }

    func handle(_ request: WebRequest) async throws -> RPCValue {
        let p = request.params ?? .object([:])
        guard !locked || request.method == "app.ready" || request.method == "app.capabilities" else {
            throw AppError.locked
        }
        switch request.method {
        case "app.ready", "app.capabilities":
            return mobileCapabilities()
        case "ui.lite":
            guard let enabled = p["lite"].bool else { throw AppError.invalid }
            preferences.set(enabled, forKey: "ui.lite")
            guard preferences.object(forKey: "ui.lite") as? Bool == enabled else { throw ConfigError.cannotSave }
            lite = enabled
            return .object(["lite": .bool(enabled)])
        case "deck.config": return try await webConfig()
        case "deck.status": return status()
        case "deck.visible": return .object(["status": status(), "sample": monitorSample])
        case "deck.restore":
            guard isForeground else { throw AppError.inactive }
            await terminals.resume()
            return status()
        case "deck.disconnect":
            await stopNetwork(clearHistory: false)
            if isForeground { await terminals.resume() }
            return .bool(true)

        case "host.save":
            let host = try (p["host"].object == nil ? p : p["host"]).decode(HostProfile.self)
            var secrets: [HostCredentials: String] = [:]
            for kind in HostCredentials.allCases {
                if let value = p[kind.rawValue].string { secrets[kind] = value }
            }
            try await config.saveHost(host, secrets: secrets)
            configChanged()
            return try .init(encoding: host)
        case "host.remove":
            try await config.deleteHost(p.identifier("id"))
            configChanged()
            return .bool(true)
        case "host.forgetPin":
            let host = try await config.snapshot().host(p.identifier("id"))
            try await config.forgetPin(host.address)
            configChanged()
            return .bool(true)
        case "host.diagnose":
            return try await onHost(p.identifier("id")) { connection in
                .object(["status": .string("ready"), "address": .string(connection.host.address)])
            }
        case "pair.scan", "pair.paste":
            sheet = .pair
            return .bool(true)

        case "term.open":
            try requireForeground()
            return try await .init(encoding: terminals.open(hostID: p.identifier("hostId"), size: p.terminalSize))
        case "term.reconnect":
            try requireForeground()
            return try await .init(encoding: terminals.reconnect(p.identifier("sid")))
        case "term.attach":
            try await terminals.attach(p.identifier("sid"))
            return .bool(true)
        case "term.detach":
            await terminals.detach()
            return .bool(true)
        case "term.ack":
            if let seq = p["seq"].int { await terminals.acknowledge(seq) }
            return .bool(true)
        case "term.resize":
            try await terminals.resize(p.terminalSize, sid: p.identifier("sid"))
            return .bool(true)
        case "term.write":
            try requireForeground()
            try await terminals.write(Data(p.text("data", limit: 64 * 1024).utf8), to: p.identifier("sid"))
            return .bool(true)
        case "term.close":
            await terminals.close(try p.identifier("sid"))
            return .bool(true)
        case "guard.detect":
            if let hit = try await guardrail.detectDangerousCommand(p.text("text", limit: 64 * 1024)) {
                return try .init(encoding: hit)
            }
            return .null

        case "files.list":
            let path = p["path"].isEmptyString ? nil : p["path"].string
            return try await onHost(p.identifier("hostId")) { connection in try .init(encoding: try await connection.listFiles(at: path)) }
        case "files.text":
            let path = try p.text("path", limit: 4096)
            return try await onHost(p.identifier("hostId")) { connection in
                let preview = try await connection.readText(at: path)
                return .string(preview.text)
            }
        case "files.textInfo":
            let path = try p.text("path", limit: 4096)
            return try await onHost(p.identifier("hostId")) { connection in try .init(encoding: try await connection.readText(at: path)) }
        case "files.image":
            let path = try p.text("path", limit: 4096)
            return try await onHost(p.identifier("hostId")) { connection in .string(try await connection.readImage(at: path).base64) }
        case "files.imageInfo":
            let path = try p.text("path", limit: 4096)
            return try await onHost(p.identifier("hostId")) { connection in try .init(encoding: try await connection.readImage(at: path)) }
        case "files.writeText":
            guard p["confirmed"].bool == true else { throw AppError.confirmation }
            let path = try p.text("path", limit: 4096)
            let data = try p.text("text", limit: 256 * 1024)
            return try await onHost(p.identifier("hostId")) { connection in
                try await connection.writeText(data, at: path)
                return .bool(true)
            }

        case "mon.watch":
            try requireForeground()
            let id = try p.identifier("hostId")
            if monitorHost == id && p["refresh"].bool != true { return monitorSample }
            stopMonitor()
            monitorHost = id
            monitorSample = sampleResponse(host: id, status: "connecting")
            monitor = Task { [weak self] in
                while !Task.isCancelled {
                    guard let self else { return }
                    let value = await self.sample(hostID: id)
                    guard !Task.isCancelled, self.monitorHost == id else { return }
                    self.monitorSample = value
                    self.emit("mon.sample", value)
                    try? await Task.sleep(for: .seconds(5))
                }
            }
            return monitorSample
        case "mon.unwatch":
            stopMonitor()
            return .bool(true)
        case "mon.sample":
            return await sample(hostID: try p.identifier("hostId"))
        case "mon.inspect":
            try requireForeground()
            let hosts = p["hostIds"].array?.compactMap(\.string) ?? []
            guard hosts.count <= 24 else { throw AppError.invalid }
            var values: [RPCValue] = []
            for host in hosts {
                try requireForeground()
                values.append(await sample(hostID: host))
            }
            return .array(values)
        case "ports.list", "containers.list":
            let command: ReadOnlyCommand = request.method == "ports.list" ? .ports : .containers
            return try await onHost(p.identifier("hostId")) { connection in
                .string(try await connection.execute(command.rawValue).checkedText())
            }

        case "notebook.save":
            var item = try p["item"].decode(NotebookEntry.self)
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            item.createdAt = item.createdAt ?? now
            item.updatedAt = now
            try await config.saveEntry(item, secret: p["secret"].string)
            configChanged()
            return try .init(encoding: item)
        case "notebook.remove":
            try await config.deleteEntry(p.identifier("id"))
            configChanged()
            return .bool(true)
        case "notebook.params":
            return try .init(encoding: NotebookParameters.parameters(in: p.text("text", limit: 80_000)))
        case "notebook.fill":
            return .string(NotebookParameters.filling(try p.text("text", limit: 80_000),
                                                     values: p["values"].object?.compactMapValues(\.string) ?? [:]))
        case "notebook.secretSend":
            guard p["confirmed"].bool == true else { throw AppError.confirmation }
            let sid = try p.identifier("sid")
            let id = try p.identifier("id")
            guard let secret = try await config.notebookSecret(id), !secret.isEmpty,
                  !secret.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
                throw AppError.invalid
            }
            let owned = await config.snapshot().notebook.first { $0.id == id }
            if let hostId = owned?.hostId, !hostId.isEmpty,
               termViews.first(where: { $0.sid == sid })?.hostId != hostId { throw AppError.secretTarget }
            try requireForeground()
            try await terminals.write(Data(secret.utf8), to: sid)
            return .bool(true)

        case "traffic.live":
            let id = try p.identifier("id")
            return try .init(encoding: openForwards[id]?.live ?? TrafficSnapshot())
        case "tunnel.save":
            let tunnel = try (p["tunnel"].object == nil ? p : p["tunnel"]).decode(TunnelProfile.self)
            guard openForwards[tunnel.id] == nil, pendingForwards[tunnel.id] == nil else { throw AppError.forwardBusy }
            try await config.saveTunnel(tunnel)
            configChanged()
            return try .init(encoding: tunnel)
        case "tunnel.start":
            return try await startForward(p.identifier("id"))
        case "tunnel.stop":
            stopForward(try p.identifier("id"))
            return .bool(true)
        case "tunnel.remove":
            let id = try p.identifier("id")
            stopForward(id)
            try await config.deleteTunnel(id)
            configChanged()
            return .bool(true)
        case "remote.status", "remote.tunnelStart", "remote.tunnelStop":
            try requireForeground()
            let operation: RemoteCoreClient.Operation
            switch request.method {
            case "remote.tunnelStart": operation = .start(try p.identifier("id"))
            case "remote.tunnelStop": operation = .stop(try p.identifier("id"))
            default: operation = .status
            }
            return try await .init(encoding: RemoteCoreClient(transport: transport).request(operation, hostID: p.identifier("hostId")))

        case "settings.get": return settings()
        case "settings.save":
            if let theme = Self.validTheme(p["theme"].string) {
                unlockedTheme = theme
                preferences.set(theme, forKey: "theme")
            }
            if let font = p["font"].int { preferences.set(min(28, max(10, font)), forKey: "font") }
            emit("preferences.changed", settings())
            return settings()
        case "lock.setup":
            sheet = .lockSetup
            return .bool(true)
        case "lock.now":
            guard access.enabled else { return .bool(false) }
            await lock()
            return .bool(true)
        case "clipboard.copy":
            let text = try p.text("text", limit: 64 * 1024)
            guard !text.localizedCaseInsensitiveContains("sshdeck://pair?") else { throw AppError.invalid }
            UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
            return .bool(true)
        case "clipboard.paste":
            let text = UIPasteboard.general.string ?? ""
            guard text.utf8.count <= 64 * 1024, !text.localizedCaseInsensitiveContains("sshdeck://pair?") else {
                throw AppError.invalid
            }
            return .string(text)
        default:
            return try await soleilRequest(request.method, p)
        }
    }

    func revokeForeground() {
        isForeground = false
        temporarilyHidden = true
        clearSoleil()
        closeForwards()
    }

    private func closeForwards() {
        pendingForwards.removeAll()
        for forward in openForwards.values { forward.close() }
        openForwards.removeAll()
    }

    func setScene(_ phase: ScenePhase) async {
        temporarilyHidden = phase != .active
        switch phase {
        case .active:
            isForeground = true
            if !locked {
                emit("deck.visible", .object(["status": status(), "sample": monitorSample]))
                emit("devices.changed", .null)
                await terminals.resume()
            }
        case .background:
            isForeground = false
            if access.enabled { await lock() }
            else {
                closeTrust(false)
                sheet = nil
                await stopNetwork(clearHistory: false)
                emit("deck.hidden", .null)
            }
        default: break
        }
    }

    func lock() async {
        locked = true
        sheet = nil
        closeTrust(false)
        emit("deck.hidden", .null)
        await stopNetwork(clearHistory: true)
    }

    func unlocked() async {
        guard isForeground else { return }
        locked = false
        lockMessage = nil
        emit("deck.visible", .object(["status": status(), "sample": monitorSample]))
        await terminals.resume()
    }

    func closeTrust(_ answer: Bool) {
        let reply = trustReply
        trustReply = nil
        trustDialog = nil
        reply?.resume(returning: answer)
    }

    func configChanged() { emit("deck.configChanged", .null) }

    func preferencesChanged() { emit("preferences.changed", settings()) }

    func receivePair(_ uri: String) async throws -> PairTransfer {
        try requireForeground()
        #if DEBUG && targetEnvironment(simulator)
        return try await PairTransfer.receive(uri, allowLoopback: fixturePort != nil)
        #else
        return try await PairTransfer.receive(uri)
        #endif
    }

    func commitPair(_ transfer: PairTransfer) async throws -> ImportCounts {
        try requireForeground()
        let counts = try await config.importPair(transfer)
        if counts.devices > 0 { emit("devices.changed", .null) }
        configChanged()
        return counts
    }

    private func confirmTrust(_ prompt: HostTrustPrompt) async -> Bool {
        guard isForeground, !locked, trustReply == nil else { return false }
        return await withCheckedContinuation { reply in
            trustReply = reply
            let request = TrustDialog(prompt: prompt)
            trustDialog = request
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(43))
                if self?.trustDialog?.id == request.id { self?.closeTrust(false) }
            }
        }
    }

    private func terminalEvent(_ action: TerminalEvent) {
        switch action {
        case .sessions(let views):
            termViews = views
            publishStatus()
        case .output(let output):
            guard !locked, isForeground else { return }
            if let result = try? RPCValue(encoding: output) { emit("term.output", result) }
        case .exit(let sid):
            emit("term.exit", .object(["sid": .string(sid)]))
        }
    }

    func onHost(_ id: String, _ perform: (SSHConnection) async throws -> RPCValue) async throws -> RPCValue {
        try requireForeground()
        let client = try await transport.connect(to: id)
        defer { client.close() }
        try requireForeground()
        return try await perform(client)
    }

    func requireForeground() throws {
        guard isForeground, !locked else { throw AppError.inactive }
    }

    private func sample(hostID: String) async -> RPCValue {
        do {
            let sample = try await onHost(hostID) { connection in
                let result = try await connection.execute(ReadOnlyCommand.monitor.rawValue).checkedText()
                return try .init(encoding: MonitorSample.parse(result))
            }
            return sampleResponse(host: hostID, status: "ready", sample: sample)
        } catch {
            return sampleResponse(host: hostID, status: "error", error: error.localizedDescription)
        }
    }

    private func sampleResponse(host: String, status: String, sample: RPCValue = .null, error: String? = nil) -> RPCValue {
        .object(["hostId": .string(host), "status": .string(status), "s": sample, "error": error.map(RPCValue.string) ?? .null])
    }

    private func stopMonitor() {
        monitor?.cancel()
        monitor = nil
        monitorHost = nil
        monitorSample = .null
    }

    private func stopNetwork(clearHistory: Bool) async {
        stopMonitor()
        clearSoleil()
        closeForwards()
        await terminals.suspend(clearHistory: clearHistory)
        publishStatus()
    }

    private func startForward(_ id: String) async throws -> RPCValue {
        try requireForeground()
        if let current = openForwards[id], current.isActive { return .int(current.port) }
        guard pendingForwards[id] == nil else { throw AppError.forwardBusy }
        let ticket = UUID()
        pendingForwards[id] = ticket
        publishStatus()
        defer {
            if pendingForwards[id] == ticket { pendingForwards.removeValue(forKey: id); publishStatus() }
        }
        guard let tunnel = await config.snapshot().tunnels.first(where: { $0.id == id }), tunnel.type == "local",
              let host = tunnel.destHost, let port = tunnel.destPort else { throw AppError.forwardType }
        let client = try await transport.connect(to: tunnel.hostId, via: tunnel.viaHostIds ?? [])
        do {
            let forward = try await client.forward(localPort: tunnel.bindPort ?? 0, to: host, port: port)
            guard isForeground, !locked, pendingForwards[id] == ticket else {
                forward.close()
                throw AppError.inactive
            }
            openForwards[id] = forward
            return .int(forward.port)
        } catch {
            client.close()
            throw error
        }
    }

    private func stopForward(_ id: String) {
        pendingForwards.removeValue(forKey: id)
        openForwards.removeValue(forKey: id)?.close()
        publishStatus()
    }

    private func webConfig() async throws -> RPCValue {
        let snapshot = await config.snapshot()
        var hosts: [RPCValue] = []
        for host in snapshot.hosts {
            var value = try RPCValue(encoding: host).object ?? [:]
            let credentials = await config.credentialsAvailable(for: host.id)
            value["hasPassword"] = .bool(credentials.contains("password"))
            value["hasPrivateKey"] = .bool(credentials.contains("privateKey"))
            value["hasPassphrase"] = .bool(credentials.contains("passphrase"))
            value["fingerprint"] = snapshot.knownHosts[host.address].map { .string($0.fingerprint) } ?? .null
            hosts.append(.object(value))
        }
        return .object(["ui": .object(["lite": .bool(lite)]), "hosts": .array(hosts), "tunnels": try .init(encoding: snapshot.tunnels),
                        "notebook": try .init(encoding: snapshot.notebook)])
    }

    private func status() -> RPCValue {
        let running: [RPCValue] = openForwards.filter { $0.value.isActive }.map { id, forward in
            let traffic = forward.live
            return .object(["id": .string(id), "status": .string("running"), "localPort": .int(forward.port),
                            "rate": (try? .init(encoding: traffic.rate)) ?? .null,
                            "traffic": (try? .init(encoding: traffic.session)) ?? .null])
        }
        let starting: [RPCValue] = pendingForwards.keys.filter { openForwards[$0] == nil }.map { id in
            .object(["id": .string(id), "status": .string("starting")])
        }
        return .object(["terms": (try? .init(encoding: termViews)) ?? .array([]),
                        "tunnels": .array(running + starting), "conns": .array([]), "sessions": .int(termViews.count),
                        "forwards": .int(running.count), "monitoring": .bool(monitorHost != nil)])
    }

    private func settings() -> RPCValue {
        let font = preferences.integer(forKey: "font")
        return .object(["theme": .string(unlockedTheme), "font": .int((10...28).contains(font) ? font : 14),
                        "lockEnabled": .bool(access.enabled), "biometricsAvailable": .bool(access.hasBiometrics)])
    }

    private func publishStatus() { emit("deck.state", status()) }
    func emit(_ name: String, _ value: RPCValue) { eventSink?.sendEvent(name, value) }

    private static func argument(_ key: String, from arguments: [String]) -> String? {
        guard let index = arguments.firstIndex(of: key), arguments.indices.contains(index + 1) else { return nil }
        return arguments[index + 1]
    }

    private static func validTheme(_ name: String?) -> String? {
        guard let name, ["dark", "light", "system"].contains(name) else { return nil }
        return name
    }
}

enum AppError: LocalizedError {
    case wake, invalid, locked, inactive, method, confirmation, forwardBusy, forwardType, secretTarget, lockFailed, pinInvalid

    var errorDescription: String? {
        switch self {
        case .wake: "无法发送唤醒包，请检查局域网权限与连接"
        case .invalid: "操作参数无效"
        case .locked: "请先解锁 Soleil"
        case .inactive: "请在应用前台执行此操作"
        case .method: "此功能在 iOS 伴侣版中不可用"
        case .confirmation: "请先确认此操作"
        case .forwardBusy: "请先停止此转发"
        case .forwardType: "iOS 本地监听支持前台本地转发。其他配置可在远端核心运行。"
        case .secretTarget: "该密码条目绑定了其他主机"
        case .lockFailed: "应用锁验证失败"
        case .pinInvalid: "请填写 6 至 12 位数字密码"
        }
    }
}

extension RPCValue {
    func text(_ field: String, limit: Int) throws -> String {
        guard let value = self[field].string, value.utf8.count <= limit else { throw AppError.invalid }
        return value
    }

    func identifier(_ field: String) throws -> String {
        let value = try text(field, limit: 96)
        guard value.wholeMatch(of: /[A-Za-z0-9_-]+/) != nil else { throw AppError.invalid }
        return value
    }

    var terminalSize: TerminalSize { .init(columns: self["cols"].int ?? 80, rows: self["rows"].int ?? 24) }
    var isEmptyString: Bool { string == "" }
}
