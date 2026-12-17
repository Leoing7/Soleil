import Foundation
import XCTest
@testable import SoleilCore

final class SSHHostImportTests: XCTestCase {
    private func fixture() -> SSHHostImport {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-ssh-config-\(UUID())")
        addTeardownBlock { try FileManager.default.removeItem(at: home) }
        return SSHHostImport(homeDirectory: home)
    }

    private func write(_ text: String, _ path: String, to fixture: SSHHostImport) throws {
        let url = fixture.homeDirectory.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try text.write(to: url, atomically: true, encoding: .utf8)
    }

    func testLiteralAliasesAndFirstValues() throws {
        let config = fixture()
        try write("""
        # comment
        Host one "two" # ignored
            HostName %h.example.test
            User = first
            User second
            Port 2222
            Port 2200
            ProxyJump alice@edge.example:2201,bob@[2001:db8::1]:2202,last
            ProxyJump ignored
        Host one
            HostName other.example.test
            User later
        Host *.internal !hidden
        Host ignored !ignored
        Host=box
        Match exec "command that must never be called"
            User blocked
            Include never-read.conf
        host 'quoted'
        """, ".ssh/config", to: config)
        let items = config.suggestions()
        XCTAssertEqual(items.map(\.name), ["one", "two", "box", "quoted"])
        XCTAssertEqual(items.first?.hostName, "one.example.test")
        XCTAssertEqual(items.dropFirst().first?.hostName, "two.example.test")
        XCTAssertEqual(items.first?.menuTitle, "one（first@one.example.test:2222）")
        let expected = SSHTunnelOptions(enabled: true, host: "one", port: 2222, username: "first",
                                        jumpHosts: "alice@edge.example:2201,bob@[2001:db8::1]:2202,last")
        XCTAssertEqual(items.first?.options, expected)
        let args = SSHTunnelCommand.arguments(for: expected, localPort: 45000, targetHost: "localhost", targetPort: 3389)
        XCTAssertEqual(Array(args.suffix(3)), ["-J", expected.jumpHosts, "one"])
        XCTAssertEqual(items[2].options, SSHTunnelOptions(enabled: true, host: "box"))
        XCTAssertEqual(items[3].options.username, "")
    }

    func testIncludeArgumentsGlobSortingNestedPathsAndMissingFiles() throws {
        let config = fixture()
        try write("""
        Include missing.conf "conf.d/*.conf" "~/outside config" ./other.conf
        Host local
        """, ".ssh/config", to: config)
        try write("Host second", ".ssh/conf.d/20.conf", to: config)
        try write("Include nested.conf\nHost first", ".ssh/conf.d/10.conf", to: config)
        try write("Host nested", ".ssh/nested.conf", to: config)
        try write("Host from-home", "outside config", to: config)
        try write("Host other", ".ssh/other.conf", to: config)
        XCTAssertEqual(config.suggestions().map(\.name), ["nested", "first", "second", "from-home", "other", "local"])
    }

    func testIncludeWithinHostIsConditionalAndPreservesCallingBlock() throws {
        let config = fixture()
        try write("""
        Host alpha
            Include conditional.conf
            User calling-block
        Host beta
            User beta
        Host *
            Include glob.conf
        """, ".ssh/config", to: config)
        try write("""
        Port 2222
        Host alpha
            HostName a.example.test
        Host decoy
            User from-conditional-include
        """, ".ssh/conditional.conf", to: config)
        try write("Host global-include\n    Port 2200", ".ssh/glob.conf", to: config)
        let items = config.suggestions()
        XCTAssertEqual(items.map(\.name), ["alpha", "beta", "global-include"])
        XCTAssertEqual(items[0].hostName, "a.example.test")
        XCTAssertEqual(items[0].options.port, 2222)
        XCTAssertEqual(items[0].options.username, "calling-block")
        XCTAssertNil(items[1].options.port)
        XCTAssertEqual(items[2].options.port, 2200)
    }

    func testMatchAndWildcardUseDifferentScopes() throws {
        let config = fixture()
        try write("""
        Host b* !blocked
            Port 2222
        Match all
            User skipped
            Include ignored.conf
        Host box blocked
        Host *
            User fallback
            Port 2200
        """, ".ssh/config", to: config)
        try write("Host match-only", ".ssh/ignored.conf", to: config)
        let items = config.suggestions()
        XCTAssertEqual(items.map(\.name), ["box", "blocked"])
        XCTAssertEqual(items.map { $0.options.port }, [2222, 2200])
        XCTAssertEqual(items.map { $0.options.username }, ["fallback", "fallback"])
    }

    func testProxyCommandAndNoneKeepPrecedence() throws {
        let config = fixture()
        try write("""
        Host direct
            ProxyJump none
            ProxyJump not-selected
        Host command
            ProxyCommand echo ignored
            ProxyJump not-selected
        """, ".ssh/config", to: config)
        XCTAssertEqual(config.suggestions().map { $0.options.jumpHosts }, ["", ""])
    }

    func testIncludeGlobImportsFortyHostsFromSeparateFiles() throws {
        let config = fixture()
        try write("Include config.d/*", ".ssh/config", to: config)
        let aliases = (1...40).map { String(format: "host-%02d", $0) }
        for (index, alias) in aliases.enumerated() {
            try write("Host \(alias)\nHostName \(alias).example.test\nPort \(2200 + index)",
                      ".ssh/config.d/\(alias).conf", to: config)
        }

        let items = config.suggestions()
        XCTAssertEqual(items.map(\.name), aliases)
        XCTAssertEqual(items.map(\.hostName), aliases.map { "\($0).example.test" })
        XCTAssertEqual(items.compactMap(\.options.port), Array(2200..<2240))
    }

    func testIncludeBudgetCountsRepeatedFilesAndOnlyReturnsFullyResolvedAliases() throws {
        let config = fixture()
        try write("Include branch-1.conf\nHost first second\nHostName %h.example.test", ".ssh/config", to: config)
        for depth in 1...8 {
            let child = "branch-\(depth + 1).conf"
            try write("Include \(child) \(child)", ".ssh/branch-\(depth).conf", to: config)
        }
        try write("Port 2222", ".ssh/branch-9.conf", to: config)

        // Discovery and each alias visit 512 files independently.
        let items = config.suggestions()
        XCTAssertEqual(items.map(\.name), ["first", "second"])
        XCTAssertEqual(items.map(\.hostName), ["first.example.test", "second.example.test"])
        XCTAssertEqual(items.compactMap(\.options.port), [2222, 2222])

        try write("Include branch-10.conf branch-10.conf branch-10.conf", ".ssh/branch-9.conf", to: config)
        try write("Port 2222", ".ssh/branch-10.conf", to: config)
        XCTAssertTrue(config.suggestions().isEmpty)

        // Only the first alias enters the oversized branch. The second alias is
        // already known and must still get a fresh, complete option traversal.
        try write("""
        Host first second
            HostName %h.example.test
        Host first
            Include branch-1.conf
        Host second
            Port 2233
        """, ".ssh/config", to: config)
        let bounded = config.suggestions()
        XCTAssertEqual(bounded.map(\.name), ["second"])
        XCTAssertEqual(bounded.first?.hostName, "second.example.test")
        XCTAssertEqual(bounded.first?.options.port, 2233)
    }

    func testIncludeCyclesAndSixteenLevelLimit() throws {
        let config = fixture()
        try write("Include actual.conf depth-1.conf", ".ssh/config", to: config)
        try write("Include cycle.conf\nHost actual", ".ssh/actual.conf", to: config)
        try FileManager.default.createSymbolicLink(
            at: config.homeDirectory.appendingPathComponent(".ssh/cycle.conf"),
            withDestinationURL: config.sshConfigURL
        )
        for depth in 1...17 {
            try write("Include depth-\(depth + 1).conf\nHost depth-\(depth)", ".ssh/depth-\(depth).conf", to: config)
        }
        let aliases = config.suggestions().map(\.name)
        XCTAssertEqual(aliases, ["actual"] + (1...16).reversed().map { "depth-\($0)" })
    }
}
