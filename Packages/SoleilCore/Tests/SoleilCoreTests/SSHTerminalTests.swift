import Foundation
@testable import SoleilCore
import XCTest

final class SSHTerminalTests: XCTestCase {
    private func options(_ authentication: SSHTunnelOptions.Authentication) -> SSHTunnelOptions {
        var options = SSHTunnelOptions()
        options.host = "mini.local"
        options.username = "leo"
        options.port = 2222
        options.authentication = authentication
        options.identityFile = "~/.ssh/id_ed25519"
        return options
    }

    func testInteractiveArguments() {
        let password = SSHTerminal.arguments(for: options(.password))
        XCTAssertEqual(password.first, "-t")
        XCTAssertFalse(password.contains("-N"))
        XCTAssertFalse(password.contains("-L"))
        XCTAssertFalse(password.contains("BatchMode=yes"), "the terminal may ask")
        XCTAssertTrue(password.contains("PubkeyAuthentication=no"))
        XCTAssertEqual(Array(password.suffix(5)), ["-p", "2222", "-l", "leo", "mini.local"])

        let key = SSHTerminal.arguments(for: options(.key))
        XCTAssertTrue(key.contains("-i"))
        let shared = SSHTerminal.arguments(for: options(.password), reusing: "/tmp/cm-abc")
        XCTAssertTrue(shared.contains("ControlPath=/tmp/cm-abc"))
        XCTAssertFalse(shared.contains("PubkeyAuthentication=no"))
    }

    func testCommandFileRunsQuotedArgumentsAndRemovesItself() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-term-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: base) }
        let tricky = ["it's", "$HOME", "a b", "`id`", "\"q\""]
        let script = SSHTerminal.script(executable: "/usr/bin/printf", arguments: ["%s\\n"] + tricky, title: "Mini's")
        let url = try SSHTerminal.writeCommandFile(script, name: "Mac mini/渲染", in: base)
        XCTAssertEqual(url.pathExtension, "command")
        let mode = try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int
        XCTAssertEqual(mode, 0o700)
        let folderMode = try FileManager.default.attributesOfItem(atPath: url.deletingLastPathComponent().path)[
            .posixPermissions] as? Int
        XCTAssertEqual(folderMode, 0o700)

        let output = try await RemoteCommandRunner.run(arguments: [url.path], timeout: .seconds(5),
                                                       executableURL: URL(fileURLWithPath: "/bin/sh"))
        XCTAssertEqual(output.status, 0, "\(output.stderr)")
        let title = "\u{1B}]0;Mini's\u{07}"
        XCTAssertTrue(output.text.hasPrefix(title), output.text)
        let lines = output.text.dropFirst(title.count).components(separatedBy: "\n").filter { !$0.isEmpty }
        XCTAssertEqual(lines, tricky)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path), "removed itself")
    }
}
