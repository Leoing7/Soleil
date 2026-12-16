import SSHDeckCore
import UIKit

@MainActor
final class SoleilSession {
    var generation = UUID()
    var previews = SSHConfigSnippet.Previews()
    var desktops: [String: ForegroundForward] = [:]
    var opening: [String: UUID] = [:]
    var diskChanges: Set<String> = []

    func close(_ id: String) {
        opening[id] = nil
        desktops.removeValue(forKey: id)?.close()
    }

    func reset() {
        generation = UUID()
        previews.clear()
        opening.removeAll()
        for forward in desktops.values { forward.close() }
        desktops.removeAll()
        RdpHandoff.clean()
    }
}

extension DeckModel {
    func soleilRequest(_ method: String, _ p: RPCValue) async throws -> RPCValue {
        try requireForeground()
        let ticket = soleil.generation
        switch method {
        case "disks.list":
            return try await onHost(p.identifier("hostId")) { client in
                try .init(encoding: await ServerDisks.list(client))
            }
        case "disks.mount", "disks.unmount", "disks.eject":
            let host = try p.identifier("hostId")
            guard soleil.diskChanges.insert(host).inserted else { throw ServerDisks.Failure.stale }
            defer { soleil.diskChanges.remove(host) }
            let target = try p.text("target", limit: 512)
            let action = String(method.dropFirst("disks.".count))
            return try await onHost(host) { client in
                let updated = try await ServerDisks.change(client, action: action, target: target,
                                                           confirmed: p["confirmed"].bool == true) { [self] in
                    try await checkSession(ticket)
                }
                return try .init(encoding: updated)
            }
        case "sshConfig.preview":
            return try .init(encoding: soleil.previews.preview(p.text("text", limit: 65536)))
        case "sshConfig.import":
            let data = try soleil.previews.consume(p.identifier("token"))
            let counts = try await config.importSnippet(data)
            configChanged()
            return .object(["hosts": .int(counts.hosts), "tunnels": .int(counts.tunnels)])
        case "sshConfig.export":
            return try .init(encoding: await config.exportSnippet())
        case "devices.list":
            var rows: [RPCValue] = []
            for d in await config.snapshot().devices {
                var fields = try RPCValue(encoding: d).object ?? [:]
                fields["hasPassword"] = .bool(await config.hasDevicePassword(d.id))
                let forward = soleil.desktops[d.id]
                let active = forward?.isActive == true
                fields["active"] = .bool(active)
                fields["activePort"] = active ? .int(forward?.port ?? 0) : .null
                rows.append(.object(fields))
            }
            return .array(rows)
        case "devices.save":
            let device = try p["device"].decode(DesktopDevice.self)
            try await config.saveDevice(device, password: p["password"].string)
            closeDesktop(device.id)
            return .bool(true)
        case "devices.delete":
            let id = try p.identifier("id")
            try await config.deleteDevice(id)
            closeDesktop(id)
            return .bool(true)
        case "devices.copySecret":
            guard let password = try await config.devicePassword(p.identifier("id")), !password.isEmpty
            else { throw DeviceError.missingPassword }
            try checkSession(ticket)
            UIPasteboard.general.setItems([["public.utf8-plain-text": password]],
                                          options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(45)])
            return .bool(true)
        case "devices.wake":
            let device = try await config.snapshot().device(p.identifier("id"))
            try checkSession(ticket)
            guard fixturePort == nil else { throw AppError.wake }
            try WakeBroadcaster.send(device.wolMac)
            return .bool(true)
        case "devices.close":
            let id = try p.identifier("id")
            if let expected = p["port"].int, let current = soleil.desktops[id], current.port != expected {
                throw AppError.forwardBusy
            }
            closeDesktop(id)
            return .bool(true)
        case "devices.open":
            try await openDesktop(p.identifier("id"), program: p["appId"].string)
            return .bool(true)
        default: throw AppError.method
        }
    }

    func finishHandoff() {
        RdpHandoff.clean()
        if !temporarilyHidden && !locked { emit("devices.changed", .null) }
    }

    func clearSoleil() {
        handoff = nil
        soleil.reset()
        if !locked && !temporarilyHidden { emit("devices.changed", .null) }
    }

    private func checkSession(_ ticket: UUID) throws {
        try requireForeground()
        guard ticket == soleil.generation else { throw AppError.inactive }
    }

    private func closeDesktop(_ id: String) {
        if handoff?.deviceID == id { handoff = nil; RdpHandoff.clean() }
        soleil.close(id)
        emit("devices.changed", .null)
    }

    private func openDesktop(_ id: String, program: String?) async throws {
        guard soleil.opening.isEmpty, handoff == nil, sheet == nil else { throw AppError.forwardBusy }
        let ticket = UUID()
        soleil.opening[id] = ticket
        defer { if soleil.opening[id] == ticket { soleil.opening[id] = nil } }
        let device = try await config.snapshot().device(id)
        guard soleil.opening[id] == ticket else { throw AppError.inactive }
        var created: ForegroundForward?
        var port: Int?
        if let via = device.route.hostId {
            if let active = soleil.desktops[id], active.isActive { port = active.port }
            else {
                let client = try await transport.connect(to: via)
                do {
                    guard soleil.opening[id] == ticket else { throw AppError.inactive }
                    let forward = try await client.forward(localPort: 0, to: device.host, port: device.port)
                    created = forward
                    port = forward.port
                } catch { client.close(); throw error }
            }
        }
        do {
            try requireForeground()
            guard soleil.opening[id] == ticket, sheet == nil else { throw AppError.inactive }
            let share = try RdpHandoff(device: device, port: port, program: program)
            if let created { soleil.desktops[id] = created }
            handoff = share
            emit("devices.changed", .null)
        } catch { created?.close(); throw error }
    }
}
