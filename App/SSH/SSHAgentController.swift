import AppKit
import SoleilCore

/// Agents the user remembered in an approval panel (shared by remote desktops and SSH hosts).
@Observable @MainActor
final class AgentMemory {
    static let shared = AgentMemory()

    private(set) var remembered: RememberedAgents
    @ObservationIgnored private var identities: [UInt64: AgentIdentity] = [:]

    init() {
        remembered = RememberedAgents.store.load() ?? RememberedAgents()
    }

    /// The program behind a connection, worked out once per connection (after `initialize`).
    func identity(_ client: MCPClientInfo) -> AgentIdentity? {
        if let known = identities[client.connection] { return known }
        guard let identity = AgentIdentity.of(bridgePID: client.processID, clientName: client.name) else { return nil }
        identities[client.connection] = identity
        return identity
    }

    func isRemembered(_ client: MCPClientInfo) -> Bool { remembered.contains(identity(client)) }

    func remember(_ client: MCPClientInfo) {
        guard let identity = identity(client) else { return }
        remembered.remember(identity)
        save()
    }

    func forget(_ identity: AgentIdentity) {
        remembered.forget(identity)
        save()
    }

    func clientClosed(_ connection: UInt64) { identities[connection] = nil }

    private func save() { try? RememberedAgents.store.save(remembered) }
}

/// The SSH side of the MCP server: hosts the user shared (主机 › 分享给 Agent), the first
/// operation per connection and host confirmed in a panel, everything in 操作记录.
@Observable @MainActor
final class SSHAgentController {
    /// Hosts an Agent connection may operate on (approved), by connection.
    private(set) var approved: [UInt64: Set<String>] = [:]
    private(set) var clientNames: [UInt64: String] = [:]
    @ObservationIgnored private var running: [String: [UUID: Task<MCPToolResult, Never>]] = [:]
    @ObservationIgnored private let approval = AIControlApproval()
    /// One panel per host at a time; parallel operations of the same connection wait for it.
    @ObservationIgnored private var asking: [String: (connection: UInt64, task: Task<Bool, Never>)] = [:]
    @ObservationIgnored private let activity = ActivityRecorder.shared
    /// The menu bar's sun follows Agent access.
    @ObservationIgnored var onChange: (() -> Void)?
    let tool: SSHToolModel
    let containers: ContainersModel
    let tunnels: SSHTunnelManager
    let jobs: BackgroundJobsModel

    /// The app's controller, for host views.
    static weak var current: SSHAgentController?

    init(tool: SSHToolModel, containers: ContainersModel, tunnels: SSHTunnelManager, jobs: BackgroundJobsModel) {
        self.tool = tool
        self.containers = containers
        self.tunnels = tunnels
        self.jobs = jobs
    }

    var sharedHosts: [SSHHostRecord] { tool.records.filter { tool.meta($0.alias).agentShare } }

    func isShared(_ alias: String) -> Bool { tool.record(alias) != nil && tool.meta(alias).agentShare }

    /// Hosts some Agent is allowed to operate on right now.
    var operatingAliases: Set<String> { approved.values.reduce(into: Set<String>()) { $0.formUnion($1) } }

    // MARK: User controls

    func setShared(_ alias: String, _ shared: Bool) {
        tool.updateMeta(alias) { $0.agentShare = shared }
        activity.record(.agent, host: alias, shared ? "分享给 Agent" : "停止分享给 Agent")
        if !shared { stopAgents(alias) }
    }

    /// Takes back every approval on `alias` and cancels what Agents are running there.
    func stopAgents(_ alias: String) {
        for connection in approved.keys { approved[connection]?.remove(alias) }
        approval.cancel(Self.panelID(alias))
        for task in running[alias, default: [:]].values { task.cancel() }
        running[alias] = nil
        onChange?()
    }

    func stopAll() {
        for alias in Set(running.keys).union(operatingAliases) { stopAgents(alias) }
        approved = [:]
        onChange?()
    }

    func clientClosed(_ connection: UInt64) {
        approved[connection] = nil
        clientNames[connection] = nil
        onChange?()
    }

    private static func panelID(_ alias: String) -> UUID { SSHHostConnection.stableID("agent-host:" + alias) }

    // MARK: Calls

    func call(_ name: String, arguments: [String: MCPJSON], client: MCPClientInfo) async -> MCPToolResult {
        let request: SSHAgentTools.Request
        switch SSHAgentTools.parse(name, arguments) {
        case let .failure(result): return result
        case let .success(parsed): request = parsed
        }
        clientNames[client.connection] = client.displayName

        var alias = request.alias
        if case let .setTunnel(id, _) = request {
            guard let tunnel = tunnels.tunnels.first(where: { $0.id.uuidString.lowercased() == id.lowercased() }),
                  isShared(tunnel.host) else {
                return .failure("not_found", "No tunnel \(id) on a shared host; call tunnel_list.")
            }
            alias = tunnel.host
        }
        if let alias, !isShared(alias) {
            return .failure("not_shared", "Host \(alias) is not shared with you; call ssh_list_hosts. "
                + "Ask the user to turn on 分享给 Agent for it in Soleil if you need it.")
        }
        if request.isOperation, let alias {
            guard await approve(alias, request: request, client: client) else {
                activity.record(.agent, host: alias, request.activity.action, detail: request.activity.detail, ok: false,
                                actor: client.displayName)
                return .failure("approval_denied", "The user did not allow you to operate on \(alias). "
                    + "Stop and wait for the user; do not retry.")
            }
        }

        let key = UUID()
        let task = Task { await self.perform(request, client: client) }
        if let alias { running[alias, default: [:]][key] = task }
        let result = await task.value
        if let alias { running[alias]?[key] = nil }
        if task.isCancelled {
            return .failure("stopped_by_user", "The user stopped Agent access to \(alias ?? "this host"). "
                + "Stop and wait for the user.")
        }
        if request.isOperation || result.isError, !request.recordsItself, let alias {
            activity.record(.agent, host: alias, request.activity.action, detail: request.activity.detail,
                            ok: !result.isError, actor: client.displayName)
        }
        return result
    }

    private func approve(_ alias: String, request: SSHAgentTools.Request, client: MCPClientInfo) async -> Bool {
        if approved[client.connection]?.contains(alias) == true { return true }
        if let pending = asking[alias] {
            if pending.connection == client.connection { return await pending.task.value }
            // Another Agent is asking about this host: answer that one first.
            _ = await pending.task.value
            return await approve(alias, request: request, client: client)
        }
        let task = Task { await ask(alias, request: request, client: client) }
        asking[alias] = (client.connection, task)
        let allowed = await task.value
        asking[alias] = nil
        return allowed
    }

    private func ask(_ alias: String, request: SSHAgentTools.Request, client: MCPClientInfo) async -> Bool {
        let memory = AgentMemory.shared
        if memory.isRemembered(client) {
            approved[client.connection, default: []].insert(alias)
            activity.record(.agent, host: alias, "允许 Agent 操作（已记住）", actor: client.displayName)
            onChange?()
            return true
        }
        let answer = await approval.ask(
            client: client.displayName, processID: client.processID, device: alias, profileID: Self.panelID(alias),
            engine: nil, headline: "\(client.displayName) 请求在 \(alias) 上操作",
            detail: "第一项：\(String(request.summary.prefix(160)))\n允许运行命令、写文件、启停容器、开关隧道和后台任务。",
            canRemember: memory.identity(client) != nil)
        guard answer.allowed, isShared(alias) else { return false }
        if answer.remember { memory.remember(client) }
        approved[client.connection, default: []].insert(alias)
        activity.record(.agent, host: alias, "允许 Agent 操作", actor: client.displayName)
        onChange?()
        return true
    }

    private func perform(_ request: SSHAgentTools.Request, client: MCPClientInfo) async -> MCPToolResult {
        do {
            switch request {
            case .listHosts:
                let rows: [MCPJSON] = sharedHosts.map { record in
                    let meta = tool.meta(record.alias)
                    var row: [String: MCPJSON] = ["alias": .string(record.alias), "host": .string(record.resolvedHost)]
                    if !record.resolvedUser.isEmpty { row["user"] = .string(record.resolvedUser) }
                    if let port = record.resolvedPort { row["port"] = .number(Double(port)) }
                    if !meta.group.isEmpty { row["group"] = .string(meta.group) }
                    if !meta.note.isEmpty { row["note"] = .string(String(meta.note.prefix(500))) }
                    row["operate"] = .string(approved[client.connection]?.contains(record.alias) == true
                                             ? "approved" : "asks_first")
                    return .object(row)
                }
                return text(["hosts": .array(rows)])

            case let .run(alias, command, timeout):
                let token = JobScript.newID()
                let output: RemoteCommandOutput
                do {
                    output = try await run(alias, SSHAgentTools.runScript(command, token: token), timeout: timeout,
                                           limit: SSHAgentTools.maximumRunOutput * 4)
                } catch {
                    endRemoteCommand(alias, token: token)
                    throw error
                }
                if Task.isCancelled { endRemoteCommand(alias, token: token) }
                let clipped = SSHAgentTools.clippedOutput(output.stdout)
                return text(["exit_status": .number(Double(output.status)), "output": .string(clipped.text),
                             "truncated": .bool(clipped.truncated)], isError: false)

            case let .listDirectory(alias, path):
                let output = try await run(alias, SSHAgentTools.listDirectoryScript(path), timeout: 30,
                                           limit: SSHAgentTools.maximumRunOutput)
                guard output.succeeded else { return .failure("command_failed", output.text) }
                return MCPToolResult(content: [.text(output.text)])

            case let .readFile(alias, path, maxBytes):
                let output = try await run(alias, SSHAgentTools.readFileScript(path, maxBytes: maxBytes), timeout: 60,
                                           limit: maxBytes + 4096)
                guard output.succeeded, let read = SSHAgentTools.parseRead(output.stdout) else {
                    return .failure("read_failed", output.stderr.last ?? "Could not read \(path).")
                }
                if read.bytes.contains(0) {
                    return .failure("binary_file", "\(path) is not text (\(read.size) bytes).")
                }
                return text(["path": .string(path), "size": .number(Double(read.size)),
                             "truncated": .bool(read.bytes.count < read.size),
                             "content": .string(String(decoding: read.bytes, as: UTF8.self))])

            case let .writeFile(alias, path, content, mode):
                let output = try await run(alias, SSHAgentTools.writeFileScript(path, content: content, mode: mode),
                                           timeout: 60, limit: 64 * 1024)
                guard output.succeeded else {
                    let reason = output.stderr.last ?? "exit status \(output.status)"
                    return .failure(output.status == 5 ? "exists" : "write_failed", reason)
                }
                return text(["path": .string(path), "bytes": .number(Double(content.utf8.count)), "mode": .string(mode.rawValue)])

            case let .listContainers(alias):
                let output = try await tool.connection(alias).run(ContainerScript.runner,
                                                                  input: Data(ContainerScript.list.utf8),
                                                                  timeout: .seconds(30), outputLimit: 4 << 20)
                guard let list = ContainerScript.parse(output.text) else {
                    return .failure("not_supported", "Could not read containers on \(alias).")
                }
                switch list.availability {
                case .none: return .failure("not_installed", "Neither Docker nor Podman is installed on \(alias).")
                case .denied: return .failure("permission_denied", "This user may not use \(list.runtime) on \(alias).")
                case .ready: break
                }
                let rows: [MCPJSON] = list.containers.map { container in
                    ["id": .string(String(container.id.prefix(12))), "name": .string(container.name),
                     "image": .string(container.image), "state": .string(container.state),
                     "status": .string(container.status),
                     "ports": .array(container.ports.map { port in
                         .string((port.hostPort.map { "\($0)->" } ?? "") + "\(port.containerPort)/\(port.proto)")
                     })]
                }
                return text(["runtime": .string(list.runtime), "containers": .array(rows)])

            case let .containerLogs(alias, container, lines):
                guard let script = ContainerScript.logs(container: container, lines: lines) else {
                    return .failure("invalid_argument", "Bad container reference.")
                }
                let output = try await tool.connection(alias).run(ContainerScript.runner, input: Data(script.utf8),
                                                                  timeout: .seconds(30), outputLimit: 4 << 20)
                return MCPToolResult(content: [.text(SSHAgentTools.clippedOutput(output.stdout).text)])

            case let .containerAction(alias, container, action):
                guard let script = ContainerScript.action(action, container: container) else {
                    return .failure("invalid_argument", "Bad container reference.")
                }
                let output = try await tool.connection(alias).run(ContainerScript.runner, input: Data(script.utf8),
                                                                  timeout: .seconds(60))
                containers.refresh(alias)
                guard output.succeeded else {
                    return .failure("command_failed", output.stderr.joined(separator: " "))
                }
                return text(["container": .string(container), "action": .string(action.rawValue), "done": true])

            case .listTunnels:
                let shared = Set(sharedHosts.map(\.alias))
                let rows: [MCPJSON] = tunnels.tunnels.filter { shared.contains($0.host) }.map { tunnel in
                    var row: [String: MCPJSON] = [
                        "tunnel_id": .string(tunnel.id.uuidString.lowercased()), "name": .string(tunnel.name),
                        "alias": .string(tunnel.host), "kind": .string(tunnel.kind.rawValue),
                        "listen": .string("\(tunnel.bindAddress):\(tunnel.listenPort)"),
                        "state": .string(Self.stateName(tunnels.status(tunnel.id))),
                    ]
                    if tunnel.kind.hasTarget { row["target"] = .string("\(tunnel.targetHost):\(tunnel.targetPort)") }
                    return .object(row)
                }
                return text(["tunnels": .array(rows)])

            case let .setTunnel(id, wanted):
                guard let tunnel = tunnels.tunnels.first(where: { $0.id.uuidString.lowercased() == id.lowercased() }) else {
                    return .failure("not_found", "No tunnel \(id).")
                }
                if wanted {
                    tunnels.start(tunnel.id, interactive: false)
                    for _ in 0..<60 where tunnels.status(tunnel.id) == .starting {
                        try await Task.sleep(for: .milliseconds(250))
                    }
                } else {
                    tunnels.stop(tunnel.id)
                }
                let state = tunnels.status(tunnel.id)
                if wanted, state != .running {
                    return .failure("tunnel_failed", "\(tunnel.name): \(Self.stateName(state))")
                }
                return text(["tunnel_id": .string(id), "state": .string(Self.stateName(state))])

            case let .listJobs(alias):
                let list = try await jobs.list(alias, interactive: false)
                jobs.refresh(alias)
                return text(["jobs": .array(list.map(Self.json))])

            case let .startJob(alias, command):
                let id = try await jobs.start(alias, command: command, actor: client.displayName, interactive: false)
                jobs.refresh(alias)
                return text(["job_id": .string(id), "output_path": .string(JobScript.outputPath(id: id))])

            case let .jobOutput(alias, id, lines):
                let list = try await jobs.list(alias, interactive: false)
                guard let job = list.first(where: { $0.id == id }) else {
                    return .failure("not_found", "No job \(id) on \(alias); call job_list.")
                }
                let output = try await jobs.output(alias, id: id, lines: lines, interactive: false)
                var body = Self.json(job).objectValue ?? [:]
                body["output"] = .string(SSHAgentTools.clippedOutput(Data(output.utf8)).text)
                return text(.object(body))

            case let .stopJob(alias, id):
                try await jobs.stop(alias, id: id, actor: client.displayName, interactive: false)
                jobs.refresh(alias)
                return text(["job_id": .string(id), "state": "stopped"])
            }
        } catch is CancellationError {
            return .failure("stopped_by_user", "Stopped by the user.")
        } catch let error as RemoteCommandError {
            if case .cancelled = error { return .failure("stopped_by_user", "Stopped by the user.") }
            return .failure("ssh_failed", error.message)
        } catch {
            return .failure("ssh_failed", error.localizedDescription)
        }
    }

    /// A stopped or timed-out command keeps running on the host when only ssh ends; this ends it
    /// (in its own task, since the caller's was cancelled).
    private func endRemoteCommand(_ alias: String, token: String) {
        guard let script = SSHAgentTools.stopRunScript(token: token) else { return }
        let connection = tool.connection(alias)
        Task {
            _ = try? await connection.run(HostMonitorScript.posixRunner, input: Data(script.utf8),
                                          timeout: .seconds(15), outputLimit: 64 * 1024, interactive: false)
        }
    }

    /// Commands for Agents never prompt: the host's login must already work without asking
    /// (keys, or a saved password, or an open terminal's login).
    private func run(_ alias: String, _ script: String, timeout: Int, limit: Int) async throws -> RemoteCommandOutput {
        try await tool.connection(alias).run(HostMonitorScript.posixRunner, input: Data(script.utf8),
                                             timeout: .seconds(timeout), outputLimit: limit, interactive: false)
    }

    private func text(_ body: MCPJSON, isError: Bool = false) -> MCPToolResult {
        MCPToolResult(content: [.text(body.compactString)], isError: isError)
    }

    private static func stateName(_ status: SSHTunnelManager.Status) -> String {
        switch status {
        case .stopped: "stopped"
        case .starting: "starting"
        case .running: "running"
        case .waiting: "reconnecting"
        case .needsLogin: "needs_password"
        case let .failed(reason): "failed: \(reason)"
        }
    }

    private static func json(_ job: RemoteJob) -> MCPJSON {
        var row: [String: MCPJSON] = ["job_id": .string(job.id), "state": .string(job.state.rawValue),
                                      "command": .string(job.title), "output_bytes": .number(Double(job.outputSize))]
        let formatter = ISO8601DateFormatter()
        if let started = job.started { row["started_at"] = .string(formatter.string(from: started)) }
        if let ended = job.ended { row["ended_at"] = .string(formatter.string(from: ended)) }
        if let status = job.exitStatus { row["exit_status"] = .number(Double(status)) }
        return .object(row)
    }
}
