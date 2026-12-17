import Foundation
import Testing
@testable import SoleilCore

@Suite struct SSHConfigDocumentTests {
    static let sample = """
    # my hosts
    Include conf.d/*

    Host arch
        HostName 10.0.0.24   # zerotier
        User leo
        IdentityFile ~/.ssh/id_ed25519
        IdentityFile ~/.ssh/other

    Host web db
        User admin

    # defaults for everyone
    Host *
        ServerAliveInterval 30
    """

    @Test func readsOnlySingleAliasBlocksAsEditable() {
        let document = SSHConfigDocument(text: Self.sample)
        #expect(document.editableAliases == ["arch"])
        #expect(document.allAliases == ["arch", "web", "db"])
        let entry = document.entry(for: "arch")
        #expect(entry?.hostName == "10.0.0.24")
        #expect(entry?.user == "leo")
        #expect(entry?.identityFile == "~/.ssh/id_ed25519")
        #expect(document.entry(for: "web") == nil)
    }

    @Test func textRoundTripsUnchanged() {
        let document = SSHConfigDocument(text: Self.sample + "\n")
        #expect(document.text == Self.sample + "\n")
    }

    @Test func newBlockGoesBeforeWildcardAndKeepsItsComment() throws {
        var document = SSHConfigDocument(text: Self.sample)
        try document.upsert(SSHConfigEntry(alias: "gpu", hostName: "203.0.113.163", user: "ubuntu", port: 2222,
                                           proxyJump: "labpc"))
        let text = document.text
        let gpu = try #require(text.range(of: "Host gpu"))
        let comment = try #require(text.range(of: "# defaults for everyone"))
        #expect(gpu.lowerBound < comment.lowerBound)
        #expect(text.contains("Host gpu\n    HostName 203.0.113.163\n    User ubuntu\n    Port 2222\n    ProxyJump labpc\n\n# defaults"))
        #expect(document.entry(for: "gpu")?.port == 2222)
    }

    @Test func updateKeepsCommentsIndentAndExtraIdentityFiles() throws {
        var document = SSHConfigDocument(text: Self.sample)
        var entry = try #require(document.entry(for: "arch"))
        entry.hostName = "192.168.50.50"
        entry.user = ""
        entry.port = 2200
        try document.upsert(entry, original: "arch")
        let text = document.text
        #expect(text.contains("    HostName 192.168.50.50\n"))
        #expect(!text.contains("User leo"))
        #expect(text.contains("IdentityFile ~/.ssh/other"))
        #expect(text.contains("    Port 2200\n"))
        #expect(text.contains("# my hosts"))
        #expect(text.contains("Host web db\n    User admin"))
    }

    @Test func renameAndDuplicateChecks() throws {
        var document = SSHConfigDocument(text: Self.sample)
        var entry = try #require(document.entry(for: "arch"))
        entry.alias = "web"
        #expect(throws: SSHConfigDocument.EditError.duplicate("web")) { try document.upsert(entry, original: "arch") }
        entry.alias = "jumpbox"
        try document.upsert(entry, original: "arch")
        #expect(document.editableAliases == ["jumpbox"])
        #expect(throws: SSHConfigDocument.EditError.notEditable("web")) { try document.remove(alias: "web") }
    }

    @Test func removeKeepsNextBlocksComment() throws {
        var document = SSHConfigDocument(text: Self.sample)
        try document.upsert(SSHConfigEntry(alias: "gpu", hostName: "1.2.3.4"))
        try document.remove(alias: "gpu")
        #expect(document.text == Self.sample + "\n")
        try document.remove(alias: "arch")
        #expect(!document.text.contains("arch"))
        #expect(document.text.contains("Include conf.d/*\n\nHost web db"))
    }

    @Test func rejectsUnsafeValues() {
        var document = SSHConfigDocument(text: "")
        #expect(throws: (any Error).self) { try document.upsert(SSHConfigEntry(alias: "a b")) }
        #expect(throws: (any Error).self) { try document.upsert(SSHConfigEntry(alias: "x*")) }
        #expect(throws: (any Error).self) { try document.upsert(SSHConfigEntry(alias: "ok", hostName: "-oProxyCommand=x")) }
        #expect(throws: (any Error).self) { try document.upsert(SSHConfigEntry(alias: "ok", proxyJump: "a;b")) }
        #expect(throws: (any Error).self) { try document.upsert(SSHConfigEntry(alias: "ok", identityFile: "a\nHost x")) }
    }

    @Test func quotesValuesWithSpaces() throws {
        var document = SSHConfigDocument(text: "")
        try document.upsert(SSHConfigEntry(alias: "k", identityFile: "~/My Keys/id"))
        #expect(document.text == "Host k\n    IdentityFile \"~/My Keys/id\"\n")
        #expect(document.entry(for: "k")?.identityFile == "~/My Keys/id")
    }

    @Test func saveBacksUpAndKeepsMode() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sshcfg-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: home) }
        let file = SSHConfigFile(homeDirectory: home)
        var document = try file.load()
        try document.upsert(SSHConfigEntry(alias: "a", hostName: "h"))
        #expect(try file.save(document) == nil)
        let mode = try FileManager.default.attributesOfItem(atPath: file.url.path)[.posixPermissions] as? Int
        #expect(mode == 0o600)
        try document.upsert(SSHConfigEntry(alias: "b", hostName: "h2"))
        let date = Date(timeIntervalSince1970: 1_800_000_000)
        let backup = try #require(try file.save(document, now: date))
        #expect(backup.lastPathComponent == SSHConfigFile.backupName(at: date))
        #expect(try String(contentsOf: backup, encoding: .utf8) == "Host a\n    HostName h\n")
        #expect(try file.save(document, now: date) == nil)
        let catalog = SSHHostCatalog.load(homeDirectory: home)
        #expect(catalog.map(\.alias) == ["a", "b"])
        #expect(catalog[1].resolvedHost == "h2" && catalog[1].isEditable)
    }

    @Test func terminalArgumentsUseAliasAndControlPath() {
        let args = SSHHostCommand.terminalArguments(alias: "arch", controlPath: "/tmp/cm",
                                                    remoteCommand: SSHHostCommand.tmuxCommand(session: "s1"))
        #expect(args.first == "-tt")
        #expect(args.contains("ControlPath=/tmp/cm"))
        #expect(Array(args.suffix(3)) == ["--", "arch", SSHHostCommand.tmuxCommand(session: "s1")])
        #expect(SSHHostMeta(tmuxSession: "a b;c").safeTmuxSession == "abc")
    }

    @Test func recordMatchesDeviceSSHServer() {
        let record = SSHHostRecord(alias: "arch", entry: SSHConfigEntry(alias: "arch"), resolvedHost: "10.0.0.24",
                                   resolvedUser: "leo", resolvedPort: nil, resolvedJump: "", isEditable: true)
        #expect(record.matches(SSHTunnelOptions(host: "arch")))
        #expect(record.matches(SSHTunnelOptions(host: "10.0.0.24", port: 22, username: "leo")))
        #expect(!record.matches(SSHTunnelOptions(host: "10.0.0.24", username: "root")))
        #expect(!record.matches(SSHTunnelOptions(host: "10.0.0.24", port: 2222)))
    }
}
