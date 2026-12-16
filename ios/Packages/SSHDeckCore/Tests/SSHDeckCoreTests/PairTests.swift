import CryptoKit
import Foundation
import Testing
@testable import SSHDeckCore

struct PairTests {
    private let key = SymmetricKey(size: .bits256)
    private let claim = UUID().uuidString.replacingOccurrences(of: "-", with: "")

    private func link(_ endpoint: String, key: SymmetricKey? = nil) throws -> PairLink {
        try PairLink(uri(endpoint, key: key), allowLoopback: true)
    }

    private func uri(_ endpoint: String, key: SymmetricKey? = nil) -> String {
        let encoded = endpoint.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(
            CharacterSet(charactersIn: "._-")
        )) ?? ""
        let data = (key ?? self.key).withUnsafeBytes { Data($0) }
        return "sshdeck://pair?v=1&u=\(encoded)&k=\(PairLink.base64URL(data))"
    }

    @Test func uriCanonicalAddresses() throws {
        let loopback = "http://127.0.0.1:4321/\(claim)"
        #expect(throws: PairingError.invalidLink) { try PairLink(uri(loopback)) }
        #expect(try link(loopback).port == 4321)
        for host in ["10.0.0.1", "172.16.0.1", "192.168.0.1", "100.64.0.1"] {
            #expect(try link("http://\(host):65535/\(claim)").host == host)
        }
        for host in ["8.8.8.8", "127.0.0.2", "localhost", "[::1]", "010.0.0.1", "172.32.0.1"] {
            #expect(throws: PairingError.invalidLink) { try link("http://\(host):65535/\(claim)") }
        }
        for endpoint in [
            "https://10.0.0.1:4321/\(claim)", "http://a@10.0.0.1:4321/\(claim)",
            "http://10.0.0.1:04321/\(claim)", "http://10.0.0.1:65536/\(claim)",
            "http://10.0.0.1:4321/\(claim)#a", "http://10.0.0.1:4321/\(claim)?a=b",
        ] {
            #expect(throws: PairingError.invalidLink) { try link(endpoint) }
        }
        #expect(throws: PairingError.invalidLink) { try PairLink(uri(loopback) + "&v=1", allowLoopback: true) }
    }

    private func sealed(_ config: [String: Any], tamper: Bool = false) throws -> Data {
        let box = try AES.GCM.seal(JSONSerialization.data(withJSONObject: config), using: key)
        var tag = box.tag
        if tamper { tag[tag.startIndex] ^= 1 }
        return try JSONSerialization.data(withJSONObject: [
            "v": 1, "cipher": "aes-256-gcm", "iv": Data(box.nonce).base64EncodedString(),
            "tag": tag.base64EncodedString(), "data": box.ciphertext.base64EncodedString(),
        ])
    }

    @Test func sealedDevicesOnlyImportDeclaredCredentialsOnce() async throws {
        let link = try link("http://127.0.0.1:4321/\(claim)")
        let secret = UUID().uuidString
        var data: [String: Any] = [
            "app": "ssh-deck", "format": 2,
            "hosts": [["id": "edge", "host": "127.0.0.1"]],
            "devices": [["id": "win", "name": "工作站", "host": "127.0.0.1",
                         "route": ["kind": "ssh", "hostId": "edge"]]],
            "secrets": ["d:win:password": secret, "d:other:password": UUID().uuidString]
        ]
        let config = try DeckConfiguration(vault: MemoryVault())
        let payload = try PairPayload.decode(sealed(data), link: link)
        let first = try await config.importPayload(payload)
        #expect(first.devices == 1 && first.credentials == 1)
        let matches = try await config.devicePassword("win") == secret
        #expect(matches)
        let again = try await config.importPayload(payload)
        #expect(again.credentials == 0 && again.devices == 0)
        data["hosts"] = []
        #expect(throws: PairingError.self) { try PairPayload.decode(sealed(data), link: link) }
        data["devices"] = [["id": "other", "name": secret, "host": "127.0.0.1"]]
        #expect(throws: PairingError.self) { try PairPayload.decode(sealed(data), link: link) }
    }

    @Test func envelopeIntegrity() throws {
        let link = try link("http://10.1.0.1:4321/\(claim)")
        let other = try self.link("http://10.1.0.1:4321/\(claim)", key: SymmetricKey(size: .bits256))
        let fixture: [String: Any] = ["app": "ssh-deck", "format": 2]
        _ = try PairPayload.decode(sealed(fixture), link: link)
        #expect(throws: PairingError.invalidEnvelope) { try PairPayload.decode(sealed(fixture), link: other) }
        #expect(throws: PairingError.invalidEnvelope) { try PairPayload.decode(sealed(fixture, tamper: true), link: link) }
        #expect(throws: PairingError.responseTooLarge) {
            try PairPayload.decode(Data(count: PairEnvelope.maxBytes + 1), link: link)
        }
    }

    @Test func desktopNotebookRouteAndCredentials() throws {
        let password = UUID().uuidString
        let secret = UUID().uuidString
        let fixture: [String: Any] = [
            "app": "ssh-deck", "format": 2, "from": ["host": "Mac"],
            "hosts": [
                ["id": "app", "host": "127.0.0.1", "port": 12345, "env": "prod", "jumpHostId": "jump"],
                ["id": "jump", "host": "127.0.0.1", "port": 12346, "auth": "password"],
            ],
            "tunnels": [["id": "db", "type": "local", "hostId": "app", "group": "数据库", "viaHostIds": ["jump"]]],
            "notebook": [["id": "ops", "kind": "secret", "title": "部署凭据", "updatedAt": 12829]],
            "secrets": ["h:app:password": password, "nb:ops:secret": secret],
        ]
        let payload = try PairPayload.decode(sealed(fixture), link: link("http://10.0.0.1:4321/\(claim)"))
        #expect(payload.hosts?.first?.env == "prod")
        #expect(payload.tunnels?.first?.group == "数据库")
        #expect(payload.tunnels?.first?.viaHostIds == ["jump"])
        #expect(payload.notebook?.first?.id == "ops")
        let credentials = try payload.validatedCredentials()
        #expect(credentials["h:app:password"] != nil)
        #expect(credentials["nb:ops:secret"] != nil)
    }

    @Test func metadataCannotCarrySecretAndRoutesCannotCycle() throws {
        let link = try link("http://10.0.0.1:4321/\(claim)")
        let password = UUID().uuidString
        let duplicate: [String: Any] = ["app": "ssh-deck", "format": 2, "hosts": [
            ["id": "a", "host": "a", "notes": password],
        ], "secrets": ["h:a:password": password]]
        let cycle: [String: Any] = ["app": "ssh-deck", "format": 2, "hosts": [
            ["id": "a", "host": "a", "jumpHostId": "b"], ["id": "b", "host": "b", "jumpHostId": "a"],
        ]]
        #expect(throws: PairingError.invalidConfig) { try PairPayload.decode(sealed(duplicate), link: link) }
        #expect(throws: PairingError.invalidConfig) { try PairPayload.decode(sealed(cycle), link: link) }
    }
}
