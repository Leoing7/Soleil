import CryptoKit
import Foundation
import Testing
@testable import SSHDeckCore

struct ConfigurationTests {
    @Test func trustOnFirstUseRetainsOriginalPin() async throws {
        let config = try DeckConfiguration(vault: MemoryVault())
        let type = Data("ssh-ed25519".utf8)
        func makePin() -> HostKeyPin {
            var bytes = Data([0, 0, 0, UInt8(type.count)])
            bytes.append(type)
            let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
            bytes.append(contentsOf: [0, 0, 0, UInt8(key.count)])
            bytes.append(key)
            return HostKeyPin(type: "ssh-ed25519", key: bytes.base64EncodedString())
        }
        let pin = makePin()
        let changed = makePin()
        let address = "fixture:22"
        #expect(await config.pin(for: address) == nil)
        #expect(pin.fingerprint.hasPrefix("SHA256:"))
        #expect(pin.fingerprint.count == 50)
        try await config.trust(pin, address: address)
        try await config.trust(pin, address: address)
        await #expect(throws: ConfigError.self) { try await config.trust(changed, address: address) }
        #expect(await config.pin(for: address) == pin)
        try await config.forgetPin(address)
        #expect(await config.pin(for: address) == nil)
    }

    @Test func memoryVaultAndHostIdentity() async throws {
        let vault = MemoryVault()
        let password = UUID().uuidString
        let config = try DeckConfiguration(vault: vault)
        var host = HostProfile(host: "fixture", username: "demo")
        try await config.saveHost(host, secrets: [.password: password])
        #expect(await config.credentialsAvailable(for: host.id) == ["password"])
        guard try await config.credential(.password, for: host.id) == password else {
            Issue.record("Password did not round-trip in the vault")
            return
        }
        host.name = "新标题"
        try await config.saveHost(host)
        #expect(await config.credentialsAvailable(for: host.id) == ["password"])
        host.username = "other"
        try await config.saveHost(host)
        #expect(await config.credentialsAvailable(for: host.id).isEmpty)
        #expect(try await config.credential(.password, for: host.id) == nil)
    }

    @Test func configFileStoresOnlyReferences() async throws {
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("sshdeck-tests-\(UUID().uuidString)/config.json")
        let config = try DeckConfiguration(file: file, vault: MemoryVault())
        let entry = NotebookEntry(kind: "secret", title: "凭据")
        let value = UUID().uuidString
        try await config.saveEntry(entry, secret: value)
        let written = try Data(contentsOf: file)
        let containsSecret = written.range(of: Data(value.utf8)) != nil
        #expect(!containsSecret)
        guard try await config.notebookSecret(entry.id) == value else {
            Issue.record("Notebook credential did not round-trip in the vault")
            return
        }
        try await config.deleteEntry(entry.id)
        await #expect(throws: ConfigError.self) { try await config.notebookSecret(entry.id) }
    }

    @Test func parametersAndCommandDetector() async throws {
        let command = "deploy {{ 环境 |test,prod,prod = prod}} --user {{用户=demo}} {{用户}}"
        let args = NotebookParameters.parameters(in: command)
        #expect(args.map(\.name) == ["环境", "用户"])
        #expect(args[0].options == ["test", "prod"])
        #expect(args[0].defaultValue == "prod")
        #expect(NotebookParameters.filling(command, values: ["环境": "test", "用户": "ops"]) == "deploy test --user ops ops")

        let guardrail = CommandGuard()
        #expect(try await guardrail.detectDangerousCommand("sudo docker volume prune")?.risk == "清理 Docker 资源或数据卷")
        #expect(try await guardrail.detectDangerousCommand("psql -c 'DROP TABLE sample'")?.risk == "删除数据库或表")
        #expect(try await guardrail.detectDangerousCommand("echo 'docker volume prune'") == nil)
        #expect(try await guardrail.detectDangerousCommand("cat <<'END'\nreboot\nEND") == nil)
    }

    @Test func realisticMonitorSections() throws {
        let sample = try MonitorSample.parse("""
            @@S 1700000000
            @@stat0
            cpu  10 0 4 86 0
            @@stat
            cpu  14 0 6 90 0
            @@mem
            MemTotal: 8192 kB
            MemAvailable: 2048 kB
            @@load
            0.25 0.15 0.10 1/3
            @@df
            Filesystem 1024-blocks Used Available Capacity Mounted on
            /dev/d1 1000 600 400 60% /mnt/other path
            @@gpu
            0, NVIDIA Test, 12, 42, 24000
            @@E
            """)
        #expect(sample.cpu?.total == 60)
        #expect(sample.mem?.used == 6_291_456)
        #expect(sample.load == [0.25, 0.15, 0.10])
        #expect(sample.disks.first?.mount == "/mnt/other path")
        #expect(sample.gpus.first?.memUsed == 42)
        #expect(throws: MonitorError.self) { try MonitorSample.parse("not a sample") }
    }
}
