import CryptoKit
import Foundation

public struct HostProfile: Codable, Equatable, Sendable {
    public var id: String
    public var name: String?
    public var host: String
    public var port: Int?
    public var username: String?
    public var auth: String?
    public var env: String?
    public var group: String?
    public var jumpHostId: String?
    public var tmux: Bool?
    public var tmuxName: String?
    public var notes: String?
    public var bookmarks: [String]?

    public init(id: String = UUID().uuidString, name: String? = nil, host: String, port: Int? = 22,
                username: String? = nil, auth: String? = nil, env: String? = nil, group: String? = nil,
                jumpHostId: String? = nil, tmux: Bool? = nil, tmuxName: String? = nil,
                notes: String? = nil, bookmarks: [String]? = nil) {
        self.id = id
        self.name = name
        self.host = host
        self.port = port
        self.username = username
        self.auth = auth
        self.env = env
        self.group = group
        self.jumpHostId = jumpHostId
        self.tmux = tmux
        self.tmuxName = tmuxName
        self.notes = notes
        self.bookmarks = bookmarks
    }

    public var title: String { name.flatMap { $0.isEmpty ? nil : $0 } ?? host }
    public var address: String { "\(host):\(port ?? 22)" }

    func validate() throws {
        try require(PairPayload.validID(id) && !host.isEmpty && host.utf8.count <= 253)
        try require(host.unicodeScalars.allSatisfy {
            !CharacterSet.whitespacesAndNewlines.contains($0) && !CharacterSet.controlCharacters.contains($0)
        })
        if let username {
            try require(username.unicodeScalars.allSatisfy { !CharacterSet.controlCharacters.contains($0) })
        }
        if let tmuxName, !tmuxName.isEmpty {
            try require(tmuxName.wholeMatch(of: /[A-Za-z0-9_-]{1,40}/) != nil)
        }
        try require(PairPayload.validPort(port, fallback: 22))
        try require(jumpHostId == nil || jumpHostId == "" || PairPayload.validID(jumpHostId ?? ""))
        try require(PairPayload.bounded([name, username, group], limit: 256))
        try require(PairPayload.bounded([env, auth, tmuxName], limit: 64))
        try require(PairPayload.bounded([notes], limit: 20_000))
        try require((bookmarks?.count ?? 0) <= 100 && PairPayload.bounded(bookmarks ?? [], limit: 4096))
    }

    var metadata: [String] {
        [id, name, host, username, auth, env, group, jumpHostId, tmuxName, notes].compactMap { $0 } + (bookmarks ?? [])
    }
}

public struct TunnelProfile: Codable, Equatable, Sendable {
    public var id: String
    public var name: String?
    public var hostId: String
    public var type: String
    public var bindHost: String?
    public var bindPort: Int?
    public var destHost: String?
    public var destPort: Int?
    public var viaHostIds: [String]?
    public var group: String?
    public var proxyUser: String?
    public var notes: String?

    public init(id: String = UUID().uuidString, name: String? = nil, hostId: String, type: String = "local",
                bindHost: String? = nil, bindPort: Int? = nil, destHost: String? = nil, destPort: Int? = nil,
                viaHostIds: [String]? = nil, group: String? = nil, proxyUser: String? = nil, notes: String? = nil) {
        self.id = id
        self.name = name
        self.hostId = hostId
        self.type = type
        self.bindHost = bindHost
        self.bindPort = bindPort
        self.destHost = destHost
        self.destPort = destPort
        self.viaHostIds = viaHostIds
        self.group = group
        self.proxyUser = proxyUser
        self.notes = notes
    }

    func validate() throws {
        let route = viaHostIds ?? []
        try require(PairPayload.validID(id) && PairPayload.validID(hostId))
        try require(["local", "remote", "dynamic", "rdynamic"].contains(type))
        try require(PairPayload.validPort(bindPort, fallback: 0, allowZero: true))
        try require(PairPayload.validPort(destPort, fallback: 0, allowZero: true))
        try require(route.count <= 5 && route.allSatisfy { PairPayload.validID($0) })
        try require(Set([hostId] + route).count == route.count + 1)
        try require(PairPayload.bounded([name, bindHost, destHost, group, proxyUser], limit: 256))
        try require(PairPayload.bounded([notes], limit: 20_000))
    }

    var metadata: [String] {
        [id, name, hostId, type, bindHost, destHost, group, proxyUser, notes].compactMap { $0 } + (viaHostIds ?? [])
    }
}

public struct HostKeyPin: Codable, Equatable, Sendable {
    public var type: String
    public var key: String

    public init(type: String, key: String) {
        self.type = type
        self.key = key
    }

    public var fingerprint: String {
        guard let keyData = Data(base64Encoded: key) else { return "" }
        return "SHA256:" + Data(SHA256.hash(data: keyData)).base64EncodedString()
            .replacingOccurrences(of: "=", with: "")
    }

    func validate() throws {
        try require(type.wholeMatch(of: /[a-zA-Z0-9@._+-]{1,80}/) != nil)
        guard key.utf8.count <= 32768, let blob = PairEnvelope.canonicalBase64(key), blob.count >= 5
        else { throw PairingError.invalidConfig }
        let width = Int(blob.prefix(4).reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
        try require(width <= 80 && 4 + width < blob.count)
        try require(String(data: blob.dropFirst(4).prefix(width), encoding: .ascii) == type)
    }
}

public struct NotebookEntry: Codable, Equatable, Sendable {
    public var id: String
    public var kind: String
    public var title: String?
    public var text: String?
    public var user: String?
    public var machine: String?
    public var hostId: String?
    public var createdAt: Int64?
    public var updatedAt: Int64?

    public init(id: String = UUID().uuidString, kind: String, title: String? = nil, text: String? = nil,
                user: String? = nil, machine: String? = nil, hostId: String? = nil,
                createdAt: Int64? = nil, updatedAt: Int64? = nil) {
        self.id = id
        self.kind = kind
        self.title = title
        self.text = text
        self.user = user
        self.machine = machine
        self.hostId = hostId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    func validate() throws {
        try require(PairPayload.validID(id, max: 64) && ["cmd", "secret", "note"].contains(kind))
        try require(PairPayload.bounded([title, user], limit: 200))
        try require(PairPayload.bounded([text], limit: 20_000))
        try require(PairPayload.bounded([hostId, machine], limit: 64))
        let label = kind == "cmd" ? text : title
        try require(!(label ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        if let createdAt { try require((0...8_640_000_000_000_000).contains(createdAt)) }
        if let updatedAt { try require((0...8_640_000_000_000_000).contains(updatedAt)) }
    }

    var metadata: [String] {
        [id, kind, title, text, user, machine, hostId].compactMap { $0 }
    }
}
