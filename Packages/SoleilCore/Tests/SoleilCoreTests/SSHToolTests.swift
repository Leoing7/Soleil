import Foundation
import Testing
@testable import SoleilCore

@Suite struct SSHToolTests {
    @Test func notebookParametersAndFill() {
        let item = NotebookItem(kind: .command, title: "logs", body: "tail -n {{行数}} {{ file }} | grep {{行数}}")
        #expect(item.parameters == ["行数", "file"])
        #expect(item.filled(["行数": "50", "file": "/var/log/x"]) == "tail -n 50 /var/log/x | grep 50")
        #expect(item.filled([:]) == "tail -n   | grep ")
        #expect(NotebookItem(kind: .command, title: "", body: "echo {{}} {x}").parameters.isEmpty)
        #expect(item.applies(to: "any"))
        #expect(!NotebookItem(kind: .note, title: "", host: "a").applies(to: "b"))
    }

    @Test func notebookNeverEncodesPasswords() throws {
        let item = NotebookItem(kind: .password, title: "root")
        let json = String(decoding: try JSONEncoder().encode(item), as: UTF8.self)
        #expect(!json.contains("password\":\""))
        #expect(item.secretAccount == "ssh-note:" + item.id.uuidString)
    }

    @Test func uploadInputAndResult() {
        let input = TerminalUpload.input(directory: "~/x", name: "a b.txt", data: Data("hi".utf8))
        #expect(String(decoding: input, as: UTF8.self) == "~/x\na b.txt\nhi")
        let output = RemoteCommandOutput(status: 0, stdout: Data("SOLEIL-UP a b (2).txt\n".utf8), stderr: [])
        #expect(TerminalUpload.storedName(output) == "a b (2).txt")
        #expect(!TerminalUpload.script.source.contains("'") && !TerminalUpload.script.source.contains("\\"))
    }

    @Test func uploadScriptRunsLocally() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("up-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        func run(_ name: String, _ text: String) throws -> String {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = ["-c", TerminalUpload.script.source]
            let input = Pipe(), output = Pipe()
            process.standardInput = input
            process.standardOutput = output
            try process.run()
            input.fileHandleForWriting.write(TerminalUpload.input(directory: folder.path, name: name, data: Data(text.utf8)))
            try input.fileHandleForWriting.close()
            process.waitUntilExit()
            return String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        }
        #expect(try run("n.tar.gz", "one").contains("SOLEIL-UP n.tar.gz"))
        #expect(try run("n.tar.gz", "two").contains("SOLEIL-UP n.tar (2).gz"))
        #expect(try run("plain", "x").contains("SOLEIL-UP plain"))
        #expect(try run("plain", "y").contains("SOLEIL-UP plain (2)"))
        #expect(try String(contentsOf: folder.appendingPathComponent("n.tar.gz"), encoding: .utf8) == "one")
        #expect(try run("../evil", "z").isEmpty)
        let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
        #expect(!names.contains { $0.hasSuffix(".soleil-part") })
    }

    @Test func sshLinks() throws {
        let link = try #require(SoleilLink.parse(URL(string: "soleil://terminal/arch")!))
        #expect(link.action == .terminal && link.device == "arch" && link.action.isSSH)
        #expect(SoleilLink.parse(URL(string: "soleil://ssh-files/arch")!)?.action == .sshFiles)
        #expect(SoleilLink.parse(URL(string: "soleil://terminal/arch?host=1.2.3.4")!) == nil)
    }

    @Test func diagnosisArguments() {
        let args = SSHHostDiagnosis.arguments(hops: ["me@jump:2222", "inner", "arch"], index: 2)
        #expect(args.contains("-J"))
        #expect(args[args.firstIndex(of: "-J")! + 1] == "me@jump:2222,inner")
        #expect(Array(args.suffix(3)) == ["--", "arch", "exit"])
        let first = SSHHostDiagnosis.arguments(hops: ["me@jump:2222", "arch"], index: 0)
        #expect(!first.contains("-J") && first.contains("ssh://me@jump:2222"))
        #expect(args.contains("BatchMode=yes"))
    }

    @Test func diagnosisAgainstClosedPort() async {
        let collected = Collected()
        await SSHHostDiagnosis.run(hops: ["ssh://nobody@127.0.0.1:1"]) { steps in collected.steps = steps }
        let steps = await MainActor.run { collected.steps }
        guard case .failed(let title, _) = steps.last?.outcome else {
            Issue.record("expected failure, got \(String(describing: steps.last?.outcome))")
            return
        }
        #expect(!title.isEmpty)
    }

    @MainActor final class Collected { var steps: [SSHHostDiagnosis.Step] = [] }
}

@Suite struct SSHSavedPasswordTests {
    @Test func toolPasswordsAreNamedAndOrphanedByTheirOwner() {
        let note = UUID()
        let host = SavedPasswordEntry(account: SSHHostCommand.secretAccount(alias: "arch"), label: "", binding: "ssh:leo@h:22")
        let noteEntry = SavedPasswordEntry(account: "ssh-note:" + note.uuidString, label: "", binding: "")
        let device = UUID()
        let rdp = SavedPasswordEntry(account: device.uuidString, label: "", binding: "")
        #expect(host.sshHostAlias == "arch" && host.profileID == nil && host.kind == .ssh)
        #expect(noteEntry.noteID == note && noteEntry.profileID == nil)
        #expect(rdp.profileID == device && rdp.sshHostAlias == nil)
        let all = [host, noteEntry, rdp]
        #expect(SavedPasswordList.orphans(all, known: [device], sshHosts: ["arch"], notes: [note]).isEmpty)
        #expect(SavedPasswordList.orphans(all, known: [device], sshHosts: [], notes: []).map(\.account)
                == [host.account, noteEntry.account])
    }
}

@Suite struct StartupCommandListTests {
    @Test func oldTextBecomesEnabledCommands() {
        let meta = SSHHostMeta(startupCommands: "sudo -i\n\n  \ncd /data\n")
        #expect(meta.startupList.map(\.text) == ["sudo -i", "cd /data"])
        #expect(meta.startupList.allSatisfy { $0.enabled })
        #expect(meta.startupLines == ["sudo -i", "cd /data"])
    }

    @Test func turnedOffCommandKeepsTextButDoesNotRun() {
        var meta = SSHHostMeta()
        meta.startupList = [StartupCommand(text: "sudo -i"), StartupCommand(text: " cd /data ", enabled: false),
                            StartupCommand(text: "   ")]
        #expect(meta.startupCommands == "sudo -i\n#off# cd /data")
        #expect(meta.startupLines == ["sudo -i"])
        #expect(meta.startupList.map(\.enabled) == [true, false])
        #expect(meta.startupList[1].text == "cd /data")
    }

    @Test func pastedLinesOfATurnedOffCommandStayOff() {
        var meta = SSHHostMeta()
        meta.startupList = [StartupCommand(text: "cd /tmp/build\nrm -rf *\r\n", enabled: false)]
        #expect(meta.startupCommands == "#off# cd /tmp/build\n#off# rm -rf *")
        #expect(meta.startupLines.isEmpty)
    }
}
