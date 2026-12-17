import AppKit
import SoleilCore
import SwiftUI

/// MCP: the user shares a connected desktop session with local AI clients (`soleil-mcp`).
///
/// - 分享画面给 AI: read-only, any local client may look.
/// - 允许 AI 操作此会话: the first client that sends input asks the user (a panel over the
///   session); only that connection may operate it. The user's own key, button or wheel press in
///   the session pauses AI input; ⌃⌥⌘. or the bar's 停止 ends it. Every stop reaches the engine,
///   which drops queued input and releases the keys and buttons AI holds.
///
/// A share has no time limit: it ends when the user stops it or with its live session (reconnect, restart, disconnect).
@Observable
@MainActor
final class AIShareController {
    private(set) var book = AIShareBook()
    /// Connected MCP clients, by connection.
    private(set) var clients: [UInt64: MCPClientInfo] = [:]
    private(set) var serverError: String?

    @ObservationIgnored private let coordinator: SessionCoordinator
    @ObservationIgnored private var server: MCPSocketServer?
    @ObservationIgnored private let notice = AIShareNotice()
    @ObservationIgnored private lazy var overlay = AIControlOverlay(controller: self)
    @ObservationIgnored private let approval = AIControlApproval()
    @ObservationIgnored private let audit = AIActionLog()
    @ObservationIgnored private var expiryTask: Task<Void, Never>?
    @ObservationIgnored private var lastLookNotice: [UUID: Date] = [:]
    @ObservationIgnored private var capturing: Set<UUID> = []
    @ObservationIgnored private var nextGrant: UInt64 = UInt64(Date().timeIntervalSince1970) << 16
    /// The last grant sent to each engine; input waits for it so it never arrives first.
    @ObservationIgnored private var grantSends: [UUID: Task<Void, Never>] = [:]
    /// Results of write calls by (connection, operation_id), so a retry never acts twice.
    @ObservationIgnored private var operations: [String: MCPToolResult] = [:]
    @ObservationIgnored private var operationOrder: [String] = []
    /// Called after shares change (the menu bar icon follows).
    @ObservationIgnored var onChange: (() -> Void)?
    /// The SSH tools (hosts shared from the SSH tool).
    @ObservationIgnored var sshAgent: SSHAgentController?
    /// The remote system Soleil's host info knows of, when the profile does not say.
    @ObservationIgnored var detectedSystem: ((UUID) -> RemoteSystem?)?
    /// The desktop size of each shared session's last capture.
    @ObservationIgnored private var desktopSizes: [UUID: (width: Int, height: Int)] = [:]
    /// Sessions whose control the user stopped (⌃⌥⌘., 停止): agents get stopped_by_user, not an
    /// invitation to ask again, until the user allows control again.
    @ObservationIgnored private var stoppedByUser: Set<UUID> = []

    static let captureMaxAge: TimeInterval = 5 * 60

    init(coordinator: SessionCoordinator) {
        self.coordinator = coordinator
    }

    var socketPath: String { MCPSocketServer.defaultSocketPath() }

    /// `Soleil.app/Contents/Helpers/soleil-mcp`, the command AI clients start.
    static var bridgePath: String {
        Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/soleil-mcp").path
    }

    func start() {
        guard server == nil else { return }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let provider = AIShareToolProvider(controller: self)
        let server = MCPSocketServer(makeSession: { info in
            MCPProtocolSession(client: info, provider: provider, serverVersion: version,
                               instructions: AIShareTools.instructions + "\n\n" + SSHAgentTools.instructions)
        }, onClose: { [weak self] info in
            Task { @MainActor in self?.clientClosed(info) }
        })
        do {
            try server.start()
            self.server = server
            serverError = nil
        } catch {
            serverError = error.localizedDescription
        }
        AIActionLog.clearFileCaptures()
    }

    func stop() {
        for share in book.shares.values where share.grant != 0 { revokeEngine(share.profileID) }
        server?.stop()
        server = nil
    }

    // MARK: State for the UI

    func share(of profileID: UUID) -> AIShare? {
        guard let share = book.shares[profileID], share.expiresAt > Date(),
              coordinator.aiShareTarget(profileID)?.liveID == share.liveID else { return nil }
        return share
    }

    func isShared(_ profileID: UUID) -> Bool { share(of: profileID) != nil }
    func allowsControl(_ profileID: UUID) -> Bool { share(of: profileID)?.allowsControl == true }
    func isOperating(_ profileID: UUID) -> Bool { share(of: profileID).map { $0.grant != 0 && !$0.paused } ?? false }
    func canShare(_ profileID: UUID) -> Bool { coordinator.aiShareTarget(profileID) != nil }

    var activeShares: [AIShare] {
        book.active(now: Date()).filter { coordinator.aiShareTarget($0.profileID)?.liveID == $0.liveID }
    }

    func enginePID(_ profileID: UUID) -> pid_t? { coordinator.engineProcessID(for: profileID) }

    func engineStats(_ profileID: UUID) -> EngineStats? {
        coordinator.metrics.snapshot(for: profileID)?.engineStats
    }

    func desktopSize(_ profileID: UUID) -> (width: Int, height: Int)? {
        if let size = desktopSizes[profileID] { return size }
        if let stats = engineStats(profileID), let width = stats.width, let height = stats.height { return (width, height) }
        return nil
    }

    // MARK: Sharing

    func toggle(_ profileID: UUID) {
        if isShared(profileID) {
            revoke(profileID, note: "已停止 Agent 分享")
        } else {
            share(profileID, control: false)
        }
    }

    /// 允许 AI 操作此会话: share with control, or turn control off again.
    func toggleControl(_ profileID: UUID) {
        if allowsControl(profileID) {
            stopControl(profileID, note: "已收回 Agent 操作权限（仍可查看画面）")
        } else {
            share(profileID, control: true)
        }
    }

    func share(_ profileID: UUID, control: Bool) {
        guard let target = coordinator.aiShareTarget(profileID) else {
            show("只能分享已连接的桌面会话（不含远程程序和 Mac 程序窗口）", for: profileID, warning: true)
            return
        }
        let system = target.system != "unknown" ? target.system
            : detectedSystem?(profileID)?.rawValue ?? target.system
        if control, system == RemoteSystem.macOS.rawValue {
            show("Mac 远端暂不支持 Agent 操作，已改为只读分享", for: profileID, warning: true)
            return share(profileID, control: false)
        }
        if server == nil { start() }
        let now = Date()
        if control { stoppedByUser.remove(profileID) }
        if var existing = share(of: profileID) {
            existing.allowsControl = control
            existing.expiresAt = AIShareBook.noExpiry
            book.share(existing)
        } else {
            desktopSizes[profileID] = nil
            book.share(AIShare(profileID: profileID, liveID: target.liveID, name: target.name, system: system,
                               startedAt: now, expiresAt: AIShareBook.noExpiry,
                               allowsControl: control))
        }
        lastLookNotice[profileID] = nil
        show(control ? "已允许 Agent 操作"
                     : "已开启 Agent 分享 · 只读", for: profileID)
        audit.record(tool: control ? "share-control" : "share", device: target.name, client: nil, status: "ok")
        changed()
    }

    /// 连接后分享给 Agent: shares a device's session as it connects, per its setting.
    func autoShare(_ profileID: UUID) {
        guard let mode = coordinator.activeLaunchProfile(for: profileID)?.security.agentAutoShare, mode != .off,
              share(of: profileID) == nil, !stoppedByUser.contains(profileID),
              coordinator.aiShareTarget(profileID) != nil else { return }
        share(profileID, control: mode == .control)
    }

    func revoke(_ profileID: UUID, note: String?) {
        if book.shares[profileID]?.grant != 0 { revokeEngine(profileID) }
        stoppedByUser.remove(profileID)
        guard let removed = book.revoke(profileID) else { return }
        approval.cancel(profileID)
        if let note { show(note, for: profileID) }
        audit.record(tool: "unshare", device: removed.name, client: nil, status: "ok")
        changed()
    }

    func revokeAll() {
        for share in book.shares.values { revoke(share.profileID, note: "已停止 Agent 分享") }
        sshAgent?.stopAll()
    }

    /// ⌃⌥⌘., the bar's 停止 or the menus: AI input ends, the share stays read-only.
    func stopControl(_ profileID: UUID, note: String? = "已停止 Agent 操作（仍可查看画面）") {
        guard let share = book.shares[profileID], share.allowsControl else { return }
        revokeEngine(profileID)
        approval.cancel(profileID)
        book.update(profileID) {
            $0.allowsControl = false
            $0.controller = nil
            $0.controllerName = nil
            $0.paused = false
        }
        stoppedByUser.insert(profileID)
        if let note { show(note, for: profileID) }
        audit.record(tool: "stop", device: share.name, client: share.controllerName, status: "ok")
        changed()
    }

    func stopAllControl() {
        for share in book.shares.values where share.allowsControl { stopControl(share.profileID) }
    }

    /// The user's own input in the session, or the bar's 暂停.
    func pause(_ profileID: UUID, byUserInput: Bool) {
        guard let share = book.shares[profileID], share.allowsControl, share.controller != nil, !share.paused else { return }
        revokeEngine(profileID)
        book.update(profileID) { $0.paused = true }
        show(byUserInput ? "Agent 已暂停" : "Agent 操作已暂停", for: profileID)
        audit.record(tool: byUserInput ? "pause-user-input" : "pause", device: share.name,
                     client: share.controllerName, status: "ok")
        changed()
    }

    func resume(_ profileID: UUID) {
        guard let share = book.shares[profileID], share.allowsControl, share.paused, share.controller != nil else { return }
        book.update(profileID) { $0.paused = false }
        grantEngine(profileID)
        show("Agent 继续操作", for: profileID)
        changed()
    }

    /// The live session reconnected, restarted or ended: what was shared is gone.
    func liveSessionChanged(_ profileID: UUID) {
        guard let share = book.shares[profileID],
              coordinator.aiShareTarget(profileID)?.liveID != share.liveID else { return }
        revoke(profileID, note: "会话已重连或结束，已停止 Agent 分享")
        // The connected status can arrive before the new live session replaces the old one.
        autoShare(profileID)
    }

    func userInput(_ profileID: UUID) {
        pause(profileID, byUserInput: true)
    }

    private func clientClosed(_ info: MCPClientInfo) {
        clients[info.connection] = nil
        sshAgent?.clientClosed(info.connection)
        AgentMemory.shared.clientClosed(info.connection)
        for share in book.shares.values where share.controller == info.connection {
            revokeEngine(share.profileID)
            book.update(share.profileID) {
                $0.controller = nil
                $0.controllerName = nil
                $0.paused = false
            }
            show("\(info.displayName) 已断开，Agent 操作结束", for: share.profileID)
        }
        operations = operations.filter { !$0.key.hasPrefix("\(info.connection):") }
        operationOrder.removeAll { $0.hasPrefix("\(info.connection):") }
        changed()
    }

    private func changed() {
        scheduleExpiry()
        overlay.refresh()
        onChange?()
    }

    private func scheduleExpiry() {
        expiryTask?.cancel()
        guard let next = book.shares.values.map(\.expiresAt).min(), next < AIShareBook.noExpiry else { return }
        expiryTask = Task { [weak self] in
            let wait = max(0, next.timeIntervalSinceNow)
            do { try await Task.sleep(for: .seconds(wait + 0.2)) } catch { return }
            guard let self else { return }
            let now = Date()
            for share in self.book.shares.values where share.expiresAt <= now {
                self.revoke(share.profileID, note: "Agent 分享已到期")
            }
            self.changed()
        }
    }

    private func show(_ text: String, for profileID: UUID, warning: Bool = false) {
        notice.show(text, warning: warning, engine: engineStats(profileID))
    }

    // MARK: Engine grants

    @discardableResult
    private func grantEngine(_ profileID: UUID) -> Task<Void, Never> {
        nextGrant += 1
        let grant = nextGrant
        book.update(profileID) { $0.grant = grant }
        let previous = grantSends[profileID]
        let send = Task { [coordinator] in
            await previous?.value
            _ = try? await coordinator.sendAIControl(.aiGrant(grant), for: profileID)
        }
        grantSends[profileID] = send
        return send
    }

    private func revokeEngine(_ profileID: UUID) {
        book.update(profileID) { $0.grant = 0 }
        Task { [coordinator] in
            _ = try? await coordinator.sendAIControl(.aiRevoke, for: profileID)
        }
    }

    // MARK: Tools

    /// The share behind a session ID, still valid for the session as it is now.
    private func validShare(_ sessionID: String) -> AIShare? {
        guard let share = book.share(sessionID: sessionID, now: Date()) else { return nil }
        guard coordinator.aiShareTarget(share.profileID)?.liveID == share.liveID else {
            revoke(share.profileID, note: "会话已重连或结束，已停止 Agent 分享")
            return nil
        }
        return share
    }

    func clientChanged(_ client: MCPClientInfo, connected: Bool) {
        clients[client.connection] = connected ? client : nil
    }

    func listSessions(client: MCPClientInfo) -> MCPToolResult {
        let rows: [MCPJSON] = activeShares.map { share in
            var row: [String: MCPJSON] = [
                "session_id": .string(share.sessionID),
                "device": .string(share.name),
                "os": .string(share.system),
                "mode": "desktop",
                "access": .string(share.allowsControl ? "control" : "read-only"),
            ]
            if share.allowsControl {
                let state: String
                if share.controller == nil { state = "awaiting_approval" }
                else if share.controller != client.connection { state = "controlled_by_other_client" }
                else if share.paused { state = "paused_by_user" }
                else { state = "active" }
                row["control_state"] = .string(state)
            }
            if let size = desktopSize(share.profileID) {
                row["desktop_width"] = .number(Double(size.width))
                row["desktop_height"] = .number(Double(size.height))
            }
            return .object(row)
        }
        let body: MCPJSON = ["sessions": .array(rows)]
        var text = body.compactString
        if rows.isEmpty {
            text += "\nNo session is shared. Ask the user to open a Soleil desktop session and choose "
                + "会话 › Agent 分享画面 (or 允许 Agent 操作此会话) in its menu bar."
        }
        return MCPToolResult(content: [.text(text)])
    }

    func screenshot(_ request: AIShareTools.ScreenshotRequest, client: MCPClientInfo) async -> MCPToolResult {
        guard let share = validShare(request.sessionID) else {
            return .failure("not_shared", "This session is not shared (or the share ended). Call list_sessions.")
        }
        guard !capturing.contains(share.profileID) else {
            return .failure("busy", "A screenshot of this session is already being taken; try again.")
        }
        capturing.insert(share.profileID)
        defer { capturing.remove(share.profileID) }

        let started = ContinuousClock.now
        let frame: (bmp: Data, capture: EngineCapture)
        do {
            frame = try await coordinator.captureForAI(share.profileID, liveID: share.liveID)
        } catch EngineControlError.screenPaused {
            return .failure("screen_paused", "The session window is hidden or minimized, so the remote screen is "
                + "not being updated. Ask the user to show the Soleil session window, then try again.")
        } catch {
            return .failure("capture_failed", error.localizedDescription)
        }
        let captured = Date()
        desktopSizes[share.profileID] = (frame.capture.width, frame.capture.height)
        let engineDone = ContinuousClock.now
        let encoded: CaptureImage.Encoded
        do {
            let capture = frame.capture
            let bmp = frame.bmp
            encoded = try await Task.detached(priority: .userInitiated) {
                try CaptureImage.encode(bmp: bmp, desktopWidth: capture.width, desktopHeight: capture.height,
                                        region: request.region, maxWidth: request.maxWidth,
                                        maxHeight: request.maxHeight, format: request.format)
            }.value
        } catch CaptureImageError.outsideDesktop {
            return .failure("invalid_argument", "region is outside the desktop "
                + "(\(frame.capture.width)×\(frame.capture.height)).")
        } catch {
            return .failure("capture_failed", "The frame could not be encoded.")
        }
        // The user may have stopped sharing while the frame was taken: deliver nothing then.
        guard let current = validShare(request.sessionID), current.liveID == share.liveID else {
            return .failure("not_shared", "The user stopped sharing this session.")
        }
        let captureID = "cap-" + UUID().uuidString.prefix(8).lowercased()
        book.record(AICapture(id: captureID, liveID: share.liveID, layout: frame.capture.layout,
                              frame: frame.capture.frame, geometry: encoded.geometry, capturedAt: captured))
        let timing = ["engine": frame.capture.engineMilliseconds,
                      "capture": Self.milliseconds(engineDone - started),
                      "encode": Self.milliseconds(ContinuousClock.now - engineDone),
                      "bytes": encoded.data.count]
        noteLook(share.profileID, client: client)
        let metadata = AIShareTools.metadata(captureID: captureID, share: current, desktopWidth: frame.capture.width,
                                             desktopHeight: frame.capture.height, geometry: encoded.geometry,
                                             capturedAt: captured, timing: timing)
        if request.toFile {
            do {
                let url = try AIActionLog.saveFileCapture(encoded.data, id: captureID, format: encoded.format)
                let body: MCPJSON = ["path": .string(url.path)]
                return MCPToolResult(content: [.text(metadata), .text(body.compactString)])
            } catch {
                return .failure("capture_failed", "The image could not be saved.")
            }
        }
        return MCPToolResult(content: [.image(encoded.data, mimeType: encoded.format.mimeType), .text(metadata)])
    }

    private static func milliseconds(_ duration: Duration) -> Int {
        Int(duration.components.seconds * 1000 + duration.components.attoseconds / 1_000_000_000_000_000)
    }

    private func noteLook(_ profileID: UUID, client: MCPClientInfo) {
        let now = Date()
        if isOperating(profileID) { return } // the bar already says so
        if let last = lastLookNotice[profileID], now.timeIntervalSince(last) < SoleilTheme.aiShareLookNoticeInterval {
            return
        }
        lastLookNotice[profileID] = now
        show("\(client.displayName) 查看了画面", for: profileID)
    }

    func stopSharing(_ sessionID: String, client: MCPClientInfo) -> MCPToolResult {
        guard let share = validShare(sessionID) else {
            return .failure("not_shared", "This session is not shared.")
        }
        revoke(share.profileID, note: "\(client.displayName) 结束了分享")
        return MCPToolResult(content: [.text(#"{"stopped":true}"#)])
    }

    // MARK: Input

    func control(_ name: String, arguments: [String: MCPJSON], client: MCPClientInfo) async -> MCPToolResult {
        let operationKey = arguments["operation_id"]?.stringValue.map { "\(client.connection):\(String($0.prefix(80)))" }
        if let operationKey, let earlier = operations[operationKey] { return earlier }
        let result = await performControl(name, arguments: arguments, client: client)
        if let operationKey, !result.isError || Self.outcomeUnknown(result) {
            operations[operationKey] = result
            operationOrder.append(operationKey)
            if operationOrder.count > 256 { operations[operationOrder.removeFirst()] = nil }
        }
        return result
    }

    private static func outcomeUnknown(_ result: MCPToolResult) -> Bool {
        if case let .text(text)? = result.content.first { return text.contains("\"outcome_unknown\"") }
        return false
    }

    private func performControl(_ name: String, arguments: [String: MCPJSON], client: MCPClientInfo) async -> MCPToolResult {
        let request: AIControlTools.Request
        switch AIControlTools.parse(name, arguments) {
        case let .failure(result): return result
        case let .success(parsed): request = parsed
        }

        // Which share, and where on the remote desktop.
        var capture: AICapture?
        let share: AIShare
        if let captureID = request.captureID {
            guard let found = book.capture(captureID) else {
                return .failure("stale_capture", "Unknown or expired capture_id; take a new screenshot.")
            }
            guard let owner = activeShares.first(where: { $0.liveID == found.liveID }) else {
                return .failure("not_shared", "This session is no longer shared. Call list_sessions.")
            }
            guard Date().timeIntervalSince(found.capturedAt) < Self.captureMaxAge else {
                return .failure("stale_capture", "That screenshot is older than 5 minutes; take a new one.")
            }
            capture = found
            share = owner
        } else {
            guard let id = AIShareTools.sessionID(arguments), let found = validShare(id) else {
                return .failure("not_shared", "This session is not shared. Call list_sessions.")
            }
            share = found
        }
        guard share.allowsControl || !stoppedByUser.contains(share.profileID) else {
            return .failure("stopped_by_user", "The user stopped your input in this session. Stop and wait for "
                + "the user; do not ask again unless the user brings it up. Screenshots still work.")
        }
        guard share.allowsControl else {
            return .failure("control_not_allowed", "The user shared this session read-only. Ask the user to choose "
                + "会话 › 允许 Agent 操作此会话 in the Soleil session window if you need to operate it.")
        }
        if share.system == RemoteSystem.macOS.rawValue {
            return .failure("unsupported_os", "Operating a Mac remote is not supported yet; it is read-only.")
        }
        if let controller = share.controller, controller != client.connection {
            return .failure("controlled_by_other_client",
                            "\(share.controllerName ?? "Another AI client") is operating this session.")
        }
        if share.paused {
            return .failure("paused_by_user", "The user paused AI input (they are using the session). Wait until "
                + "the user resumes it; do not retry in a loop.")
        }
        if share.controller == nil {
            guard await requestApproval(share, client: client) else {
                return .failure("approval_denied", "The user did not approve AI input for this session.")
            }
        }
        guard let current = book.shares[share.profileID], current.canOperate(connection: client.connection) else {
            return .failure("stopped_by_user", "AI input was stopped by the user.")
        }

        // Map the screenshot's pixels to the remote desktop.
        var remote: [AIControlTools.Point] = []
        if let capture {
            let points: [AIControlTools.Point]
            switch request {
            case let .click(_, at, _, _, _), let .move(_, at), let .scroll(_, at, _, _): points = [at]
            case let .drag(_, from, to, _): points = [from, to]
            default: points = []
            }
            for point in points {
                guard let mapped = capture.geometry.remotePoint(x: point.x, y: point.y) else {
                    return .failure("invalid_argument", "(\(point.x), \(point.y)) is outside the screenshot "
                        + "(\(capture.geometry.imageWidth)×\(capture.geometry.imageHeight)).")
                }
                remote.append(AIControlTools.Point(x: mapped.x, y: mapped.y))
            }
        }
        let events = AIControlTools.events(for: request, remote: remote)
        // A grant just made (resume) must reach the engine before this input.
        await grantSends[share.profileID]?.value
        guard let latest = book.shares[share.profileID], latest.canOperate(connection: client.connection) else {
            return .failure("stopped_by_user", "AI input was stopped by the user.")
        }
        overlay.showAction(request, remote: remote, profileID: share.profileID)
        do {
            let reply = try await coordinator.sendAIControl(
                .aiInput(grant: latest.grant, layout: capture?.layout, events: events), for: share.profileID,
                timeout: AIControlTools.expectedDuration(events))
            audit.record(tool: name, device: share.name, client: client.displayName, status: "sent",
                         detail: Self.auditDetail(request, remote: remote))
            let body: MCPJSON = ["status": "sent", "events": .number(Double(reply.sent ?? 0)),
                                 "note": "Sent to the remote desktop; take a screenshot to see the effect."]
            return MCPToolResult(content: [.text(body.compactString)])
        } catch let EngineControlError.refused(reason) {
            audit.record(tool: name, device: share.name, client: client.displayName, status: reason,
                         detail: Self.auditDetail(request, remote: remote))
            switch reason {
            case "stale-layout":
                return .failure("stale_capture", "The remote desktop changed size since that screenshot; take a new one.")
            case "revoked":
                let paused = book.shares[share.profileID]?.paused == true
                return .failure(paused ? "paused_by_user" : "stopped_by_user",
                                "The user stopped AI input; part of the input may already have been sent. Take a "
                                    + "screenshot before deciding anything else.")
            case "busy":
                return .failure("busy", "Another input is still being sent; wait for it to finish.")
            case "not-connected":
                return .failure("not_connected", "The session is not connected right now.")
            default:
                return .failure("input_failed", "The engine refused the input (\(reason)).")
            }
        } catch {
            audit.record(tool: name, device: share.name, client: client.displayName, status: "unknown")
            return .failure("outcome_unknown", "No reply from the session engine; the input may or may not have been "
                + "sent. Take a screenshot before retrying.")
        }
    }

    private static func auditDetail(_ request: AIControlTools.Request, remote: [AIControlTools.Point]) -> String {
        let points = remote.map { "\($0.x),\($0.y)" }.joined(separator: "→")
        switch request {
        case let .click(_, _, button, clicks, modifiers):
            return "\(button.rawValue)×\(clicks) \(points) \(modifiers.joined(separator: "+"))"
        case .move: return points
        case .drag: return points
        case let .scroll(_, _, down, right): return "\(points) down \(down) right \(right)"
        case let .type(_, text): return "\(text.count) 字符" // never the text itself
        case let .keys(_, keys, repeatCount): return keys.joined(separator: "+") + (repeatCount > 1 ? " ×\(repeatCount)" : "")
        }
    }

    private func requestApproval(_ share: AIShare, client: MCPClientInfo) async -> Bool {
        let memory = AgentMemory.shared
        let allowed: Bool
        if memory.isRemembered(client) {
            allowed = true
        } else {
            let answer = await approval.ask(client: client.displayName, processID: client.processID, device: share.name,
                                            profileID: share.profileID, engine: engineStats(share.profileID),
                                            canRemember: memory.identity(client) != nil)
            allowed = answer.allowed
            if answer.allowed, answer.remember { memory.remember(client) }
        }
        // The share may have changed while the user decided.
        guard allowed, let current = book.shares[share.profileID], current.liveID == share.liveID,
              current.allowsControl else { return false }
        if let controller = current.controller { return controller == client.connection }
        book.update(share.profileID) {
            $0.controller = client.connection
            $0.controllerName = client.displayName
            $0.paused = false
        }
        // The grant must reach the engine before the first input.
        await grantEngine(share.profileID).value
        audit.record(tool: "approve", device: share.name, client: client.displayName, status: "ok")
        show("已允许 \(client.displayName) 操作 · ⌃⌥⌘. 立即停止", for: share.profileID)
        changed()
        return true
    }
}

/// Bridges MCP calls (off the main actor) to the controller.
struct AIShareToolProvider: MCPToolProvider {
    let controller: AIShareController

    func tools() async -> [MCPTool] { AIShareTools.tools + AIControlTools.tools + SSHAgentTools.tools }

    func call(_ name: String, arguments: [String: MCPJSON], client: MCPClientInfo) async -> MCPToolResult {
        switch name {
        case AIShareTools.listSessions:
            return await controller.listSessions(client: client)
        case AIShareTools.screenshot:
            switch AIShareTools.parseScreenshot(arguments) {
            case let .failure(result): return result
            case let .success(request): return await controller.screenshot(request, client: client)
            }
        case AIShareTools.stopSharing:
            guard let session = AIShareTools.sessionID(arguments) else {
                return .failure("invalid_argument", "session_id is required.")
            }
            return await controller.stopSharing(session, client: client)
        case _ where AIControlTools.names.contains(name):
            return await controller.control(name, arguments: arguments, client: client)
        case _ where SSHAgentTools.names.contains(name):
            guard let ssh = await controller.sshAgent else { return .failure("unavailable", "SSH tools are not ready.") }
            return await ssh.call(name, arguments: arguments, client: client)
        default:
            return .failure("unknown_tool", name)
        }
    }

    func client(_ client: MCPClientInfo, connected: Bool) async {
        await controller.clientChanged(client, connected: connected)
    }
}

/// `~/Library/Logs/Soleil/ai-actions.jsonl`: what AI clients did and when. Typed text is
/// recorded as its length only.
@MainActor
final class AIActionLog {
    private let url: URL? = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first?
        .appendingPathComponent("Logs/Soleil/ai-actions.jsonl")

    func record(tool: String, device: String, client: String?, status: String, detail: String? = nil) {
        guard let url else { return }
        var row: [String: MCPJSON] = ["time": .string(ISO8601DateFormatter().string(from: Date())),
                                      "tool": .string(tool), "device": .string(device), "status": .string(status)]
        if let client { row["client"] = .string(client) }
        if let detail { row["detail"] = .string(detail) }
        var line = MCPJSON.object(row).encoded()
        line.append(0x0a)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let handle = try? FileHandle(forWritingTo: url) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: line)
        } else {
            FileManager.default.createFile(atPath: url.path, contents: line, attributes: [.posixPermissions: 0o600])
        }
    }

    /// `~/Library/Caches/Soleil/MCP/captures` (0700), emptied at launch.
    nonisolated static var captureDirectory: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Soleil/MCP/captures", isDirectory: true)
    }

    static func clearFileCaptures() {
        guard let directory = captureDirectory else { return }
        try? FileManager.default.removeItem(at: directory)
    }

    static func saveFileCapture(_ data: Data, id: String, format: CaptureImageFormat) throws -> URL {
        guard let directory = captureDirectory else { throw CocoaError(.fileNoSuchFile) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        // Keep the folder small: drop files older than 10 minutes.
        if let old = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]) {
            for file in old {
                let date = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
                if let date, Date().timeIntervalSince(date) > 600 { try? FileManager.default.removeItem(at: file) }
            }
        }
        let url = directory.appendingPathComponent("\(id).\(format == .jpeg ? "jpg" : "png")")
        FileManager.default.createFile(atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600])
        return url
    }
}
