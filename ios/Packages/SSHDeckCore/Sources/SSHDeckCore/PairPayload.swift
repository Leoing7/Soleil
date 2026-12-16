import CryptoKit
import Foundation

struct PairPayload: Decodable, Sendable {
    private let app: String
    private let format: Int?
    private let version: Int?
    let hosts: [HostProfile]?
    let tunnels: [TunnelProfile]?
    let knownHosts: [String: HostKeyPin]?
    let notebook: [NotebookEntry]?
    let devices: [DesktopDevice]?
    let secrets: [String: String]?

    static func decode(_ response: Data, link: PairLink) throws -> Self {
        var cleartext = try link.open(response)
        defer { cleartext.resetBytes(in: cleartext.startIndex..<cleartext.endIndex) }
        guard let payload = try? JSONDecoder().decode(Self.self, from: cleartext) else {
            throw PairingError.invalidConfig
        }
        try payload.validate(link: link)
        return payload
    }

    func validatedCredentials() throws -> [String: String] {
        let hostIDs = Set((hosts ?? []).map(\.id))
        let tunnelIDs = Set((tunnels ?? []).map(\.id))
        let desktops = Set((devices ?? []).map(\.id))
        let notebooks = Set((notebook ?? []).filter { $0.kind == "secret" }.map(\.id))
        var credentialData: [String: String] = [:]
        for (slot, value) in secrets ?? [:] {
            let fields = slot.split(separator: ":", omittingEmptySubsequences: false)
            guard fields.count == 3, !value.isEmpty else { continue }
            let id = String(fields[1])
            let kind = fields[2]
            switch fields[0] {
            case "h" where hostIDs.contains(id) && ["password", "passphrase", "privateKey"].contains(kind):
                try require(value.utf8.count <= 128 * 1024)
            case "t" where tunnelIDs.contains(id) && kind == "proxyPass":
                try require(value.utf8.count <= 128 * 1024)
            case "d" where desktops.contains(id) && kind == "password":
                try require(value.utf16.count <= 4096)
            case "nb" where notebooks.contains(id) && kind == "secret":
                try require(value.utf16.count <= 4096)
            default:
                continue
            }
            credentialData[slot] = value
        }
        return credentialData
    }

    private func validate(link: PairLink) throws {
        guard app == "ssh-deck", (1...2).contains(format ?? version ?? 0) else { throw PairingError.invalidConfig }
        let hosts = hosts ?? []
        let tunnels = tunnels ?? []
        let pins = knownHosts ?? [:]
        let notebook = notebook ?? []
        let devices = devices ?? []
        let secrets = secrets ?? [:]
        guard hosts.count <= 500, tunnels.count <= 500, pins.count <= 500, notebook.count <= 2000,
              devices.count <= 500, secrets.count <= 4000 else { throw PairingError.configTooLarge }
        try require(Set(hosts.map(\.id)).count == hosts.count && Set(tunnels.map(\.id)).count == tunnels.count)
        try require(Set(notebook.map(\.id)).count == notebook.count)
        try hosts.forEach { try $0.validate() }
        try tunnels.forEach { try $0.validate() }
        try require(Set(devices.map(\.id)).count == devices.count)
        let hostIDs = Set(hosts.map(\.id))
        for device in devices {
            if let via = device.route.hostId { try require(hostIDs.contains(via)) }
        }
        try notebook.forEach { try $0.validate() }
        let hostAddresses = Set(hosts.map(\.address))
        for (address, pin) in pins {
            try require(hostAddresses.contains(address))
            try pin.validate()
        }
        try Self.validateRoutes(hosts: hosts, tunnels: tunnels)
        _ = try validatedCredentials()
        var metadata = hosts.flatMap(\.metadata)
        metadata += tunnels.flatMap(\.metadata)
        metadata += notebook.flatMap(\.metadata)
        metadata += devices.flatMap(\.metadata)
        metadata += pins.flatMap { [$0.key, $0.value.type, $0.value.key] }
        try link.rejectCredentials(in: metadata, declared: Array(secrets.values))
    }

    static func validateRoutes(hosts: [HostProfile], tunnels: [TunnelProfile]) throws {
        let byID = Dictionary(uniqueKeysWithValues: hosts.map { ($0.id, $0) })
        for start in hosts {
            var route: Set<String> = [start.id]
            var next = start.jumpHostId
            while let id = next, !id.isEmpty {
                guard route.insert(id).inserted, let hop = byID[id] else { throw PairingError.invalidConfig }
                next = hop.jumpHostId
            }
        }
        for tunnel in tunnels {
            try require(byID[tunnel.hostId] != nil)
            try require((tunnel.viaHostIds ?? []).allSatisfy { byID[$0] != nil })
        }
    }

    static func validID(_ id: String, max: Int = 96) -> Bool {
        id.utf8.count <= max && id.wholeMatch(of: /[A-Za-z0-9_-]+/) != nil
    }

    static func validPort(_ port: Int?, fallback: Int, allowZero: Bool = false) -> Bool {
        ((allowZero ? 0 : 1)...65535).contains(port ?? fallback)
    }

    static func bounded(_ values: [String?], limit: Int) -> Bool {
        values.compactMap { $0 }.allSatisfy { $0.utf16.count <= limit && !$0.contains("\0") }
    }
}

func require(_ condition: @autoclosure () -> Bool) throws {
    if !condition() { throw PairingError.invalidConfig }
}
