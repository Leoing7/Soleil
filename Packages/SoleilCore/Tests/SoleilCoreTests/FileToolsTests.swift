import Foundation
@testable import SoleilCore
import XCTest

/// The SFTP fallback server, sync, checksums, archives and CSV.
final class FileToolsTests: XCTestCase {
    private func folder() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-tools-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        let resolved = try XCTUnwrap(realpath(url.path, nil))
        defer { free(resolved) }
        return URL(fileURLWithPath: String(cString: resolved), isDirectory: true)
    }

    private func sh(_ script: RemoteScript, input: String) throws -> (status: Int32, output: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", script.source]
        let stdin = Pipe()
        let stdout = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        try process.run()
        stdin.fileHandleForWriting.write(Data(input.utf8))
        try stdin.fileHandleForWriting.close()
        let data = stdout.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: data, as: UTF8.self))
    }

    // MARK: Server commands

    func testServerCommandShape() throws {
        XCTAssertNil(SFTPServerCommand.script(for: .subsystem))
        let root = try XCTUnwrap(SFTPServerCommand.script(for: .root))
        XCTAssertTrue(root.source.contains("exec sudo -n \"$p\""))
        XCTAssertTrue(root.source.contains("exec sudo -n perl"))
        // Goes through /bin/sh -c '…': fish would read these inside single quotes.
        for mode in [SFTPServerMode.command, .root] {
            let source = try XCTUnwrap(SFTPServerCommand.script(for: mode)).source
            XCTAssertFalse(source.contains("'") || source.contains("\\"))
        }
        let options = SSHTunnelOptions(enabled: false, host: "example.com", port: 22, username: "leo")
        let args = SSHTunnelCommand.sftpArguments(for: options, reusing: "/tmp/cp", mode: .root)
        XCTAssertFalse(args.contains("-s"))
        XCTAssertEqual(args.suffix(3).first, "--")
        XCTAssertTrue(args.last!.hasPrefix("/bin/sh -c "))
        XCTAssertEqual(SSHTunnelCommand.sftpArguments(for: options, reusing: "/tmp/cp", mode: .subsystem),
                       SSHTunnelCommand.sftpArguments(for: options, reusing: "/tmp/cp"))
    }

    /// The Perl server speaks enough SFTP for browsing, transfers, renames and chmod.
    func testPerlServer() async throws {
        try XCTSkipUnless(FileManager.default.isExecutableFile(atPath: "/usr/bin/perl"))
        let script = try XCTUnwrap(SFTPServerCommand.script(for: .command, perlOnly: true))
        let connection = SFTPConnection(arguments: ["-c", script.source], executableURL: URL(fileURLWithPath: "/bin/sh"))
        try await connection.open(timeout: .seconds(10))
        defer { connection.close() }
        let client = connection.client
        XCTAssertTrue(client.extensions.contains(SFTPClient.posixRenameExtension))

        let remote = try folder()
        let local = try folder()
        try Data("hello".utf8).write(to: remote.appendingPathComponent("a.txt"))
        try FileManager.default.createDirectory(at: remote.appendingPathComponent("sub"), withIntermediateDirectories: false)
        try FileManager.default.createSymbolicLink(atPath: remote.appendingPathComponent("link").path,
                                                   withDestinationPath: "sub")
        let resolved = try await client.realPath(remote.path + "/sub/..")
        XCTAssertEqual(resolved, remote.path)
        let files = try await client.files(in: remote.path).sorted { $0.name < $1.name }
        XCTAssertEqual(files.map(\.name), ["a.txt", "link", "sub"])
        XCTAssertEqual(files[0].size, 5)
        XCTAssertEqual(files[1].kind, .symlink)
        XCTAssertEqual(files[2].kind, .directory)

        // Upload and download a file bigger than one request.
        var bytes = [UInt8](repeating: 0, count: 700_000)
        arc4random_buf(&bytes, bytes.count)
        let big = local.appendingPathComponent("big.bin")
        try Data(bytes).write(to: big)
        let uploaded = try await client.upload(try TransferPlan.upload(big), named: "big.bin", into: remote.path,
                                               meter: TransferMeter())
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: uploaded)), Data(bytes))
        let back = try folder()
        let plan = try await client.downloadPlan(for: RemoteFile(name: "big.bin", path: uploaded, kind: .file))
        let downloaded = try await client.download(plan, named: "big.bin", into: back, meter: TransferMeter())
        XCTAssertEqual(try Data(contentsOf: downloaded), Data(bytes))

        // Renames: plain refuses an existing name, posix-rename replaces.
        let a = RemotePath.join(remote.path, "a.txt")
        do {
            try await client.rename(uploaded, to: a)
            XCTFail("plain rename must not replace")
        } catch is SFTPError {}
        try await client.posixRename(uploaded, to: a)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: a)).count, bytes.count)

        try await client.setAttributes(path: a, SFTPAttributes(permissions: 0o600))
        let mode = try FileManager.default.attributesOfItem(atPath: a)[.posixPermissions] as? NSNumber
        XCTAssertEqual(mode?.intValue, 0o600)

        let prefix = try await client.readPrefix(a, limit: 1000)
        XCTAssertEqual(prefix.data, Data(bytes.prefix(1000)))
        XCTAssertTrue(prefix.truncated)

        do {
            _ = try await client.stat(RemotePath.join(remote.path, "missing"))
            XCTFail("missing file")
        } catch let error as SFTPError {
            XCTAssertTrue(error.isNoSuchFile)
        }
        try await client.removeTree(RemotePath.join(remote.path, "sub"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: remote.appendingPathComponent("sub").path))
    }

    // MARK: .gitignore

    func testGitIgnore() {
        let ignore = GitIgnore("""
        # build output
        *.log
        /build/
        node_modules
        docs/**/*.tmp
        !keep.log
        cache/
        """)
        XCTAssertTrue(ignore.ignores("a.log", isDirectory: false))
        XCTAssertTrue(ignore.ignores("src/b.log", isDirectory: false))
        XCTAssertFalse(ignore.ignores("keep.log", isDirectory: false))
        XCTAssertTrue(ignore.ignores("build", isDirectory: true))
        XCTAssertFalse(ignore.ignores("src/build", isDirectory: true))
        XCTAssertFalse(ignore.ignores("build", isDirectory: false))
        XCTAssertTrue(ignore.ignores("web/node_modules", isDirectory: true))
        XCTAssertTrue(ignore.ignores("docs/x/y/z.tmp", isDirectory: false))
        XCTAssertTrue(ignore.ignores("docs/z.tmp", isDirectory: false))
        XCTAssertFalse(ignore.ignores("z.tmp", isDirectory: false))
        XCTAssertTrue(ignore.ignores("a/cache", isDirectory: true))
        XCTAssertFalse(ignore.ignores("a/cache", isDirectory: false))
        XCTAssertTrue(GitIgnore.empty.ignores(".git", isDirectory: true))
        XCTAssertFalse(GitIgnore.empty.ignores("main.swift", isDirectory: false))
    }

    // MARK: Sync

    func testSyncBothWays() async throws {
        let server = URL(fileURLWithPath: "/usr/libexec/sftp-server")
        try XCTSkipUnless(FileManager.default.isExecutableFile(atPath: server.path))
        let connection = SFTPConnection(arguments: [], executableURL: server)
        try await connection.open(timeout: .seconds(10))
        defer { connection.close() }
        let client = connection.client

        let local = try folder()
        let remote = try folder()
        func write(_ text: String, _ path: String, in root: URL) throws {
            let url = root.appendingPathComponent(path)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(text.utf8).write(to: url)
        }
        try write("*.log\n", ".gitignore", in: local)
        try write("main", "src/main.c", in: local)
        try write("same", "same.txt", in: local)
        try write("noise", "debug.log", in: local)
        try write("old", "src/main.c", in: remote)
        try write("extra", "extra/x.txt", in: remote)
        // Same content and time on both sides: unchanged.
        try write("same", "same.txt", in: remote)
        let time = Date(timeIntervalSince1970: 1_700_000_000)
        for root in [local, remote] {
            try FileManager.default.setAttributes([.modificationDate: time],
                                                  ofItemAtPath: root.appendingPathComponent("same.txt").path)
        }

        let ignore = GitIgnore(try String(contentsOf: local.appendingPathComponent(".gitignore"), encoding: .utf8))
        let source = try SyncTree.local(local, ignore: ignore)
        XCTAssertNil(source.entries["debug.log"])
        XCTAssertEqual(source.ignored, 1)
        let target = try await client.syncTree(remote.path, ignore: ignore)
        let plan = FolderSync(direction: .upload, source: source, target: target, deleteExtra: true)
        XCTAssertEqual(plan.count(.update), 1)
        XCTAssertEqual(plan.unchanged, 1)
        XCTAssertEqual(plan.items.filter { $0.action == .delete }.map(\.path), ["extra"])
        XCTAssertEqual(Set(plan.items.filter { $0.action == .create }.map(\.path)), [".gitignore"])
        try await plan.run(client: client, local: local, remote: remote.path, meter: TransferMeter())
        XCTAssertEqual(try String(contentsOf: remote.appendingPathComponent("src/main.c"), encoding: .utf8), "main")
        XCTAssertFalse(FileManager.default.fileExists(atPath: remote.appendingPathComponent("extra").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: remote.appendingPathComponent("debug.log").path))
        // Times are carried over, so a second plan finds nothing to do.
        let again = FolderSync(direction: .upload, source: try SyncTree.local(local, ignore: ignore),
                               target: try await client.syncTree(remote.path, ignore: ignore), deleteExtra: true)
        XCTAssertTrue(again.items.isEmpty, "\(again.items)")

        // Download: a changed remote file comes back, nothing is deleted without asking.
        try write("server edit", "src/main.c", in: remote)
        try write("only local", "local-only.txt", in: local)
        let down = FolderSync(direction: .download, source: try await client.syncTree(remote.path, ignore: ignore),
                              target: try SyncTree.local(local, ignore: ignore), deleteExtra: false)
        XCTAssertEqual(down.items.map(\.path), ["src/main.c"])
        try await down.run(client: client, local: local, remote: remote.path, meter: TransferMeter())
        XCTAssertEqual(try String(contentsOf: local.appendingPathComponent("src/main.c"), encoding: .utf8), "server edit")
        XCTAssertTrue(FileManager.default.fileExists(atPath: local.appendingPathComponent("local-only.txt").path))
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: local.appendingPathComponent("src").path)
        XCTAssertEqual(leftovers, ["main.c"])
    }

    // MARK: Scripts

    func testChecksumScriptMatchesLocal() throws {
        let root = try folder()
        let tree = root.appendingPathComponent("tree")
        try FileManager.default.createDirectory(at: tree.appendingPathComponent("a b"), withIntermediateDirectories: true)
        try Data("one".utf8).write(to: tree.appendingPathComponent("1.txt"))
        try Data("two".utf8).write(to: tree.appendingPathComponent("a b/2 two.txt"))
        let folderRun = try sh(RemoteFileScripts.checksumPosix, input: tree.path + "\n")
        XCTAssertEqual(folderRun.status, 0)
        let remote = try XCTUnwrap(RemoteFileScripts.parseChecksums(folderRun.output))
        let local = try FileChecksums.local(tree)
        XCTAssertEqual(remote, local)
        XCTAssertEqual(local.keys.sorted(), ["./1.txt", "./a b/2 two.txt"])
        XCTAssertNil(FileChecksums.differences(local, remote))

        let fileRun = try sh(RemoteFileScripts.checksumPosix, input: tree.appendingPathComponent("1.txt").path + "\n")
        XCTAssertEqual(RemoteFileScripts.parseChecksums(fileRun.output), try FileChecksums.local(tree.appendingPathComponent("1.txt")))
        var changed = local
        changed["./1.txt"] = String(repeating: "0", count: 64)
        XCTAssertEqual(FileChecksums.differences(local, changed), ["./1.txt"])
        XCTAssertFalse(RemoteFileScripts.checksumPosix.source.contains("'") || RemoteFileScripts.checksumPosix.source.contains("\\"))
    }

    func testPackUnpackAndExtract() async throws {
        let root = try folder()
        let item = root.appendingPathComponent("proj")
        try FileManager.default.createDirectory(at: item.appendingPathComponent("src"), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: item.appendingPathComponent("src/x.txt"))

        let packed = try sh(RemoteFileScripts.pack, input: item.path + "\n")
        let archive = try XCTUnwrap(RemoteFileScripts.packedPath(packed.output))
        defer { try? FileManager.default.removeItem(atPath: archive) }

        // Unpack into a new name next to the original.
        let final = root.appendingPathComponent("proj (2)").path
        let staging = root.appendingPathComponent(".proj.soleil-unpack").path
        let unpacked = try sh(RemoteFileScripts.unpack, input: [archive, staging, "proj", final].joined(separator: "\n") + "\n")
        XCTAssertEqual(unpacked.status, 0)
        XCTAssertEqual(try String(contentsOfFile: final + "/src/x.txt", encoding: .utf8), "x")
        XCTAssertFalse(FileManager.default.fileExists(atPath: staging))
        XCTAssertFalse(FileManager.default.fileExists(atPath: archive))

        // A local archive extracted by the remote script.
        let local = try await LocalArchive.pack(item, into: root)
        let named = root.appendingPathComponent("proj.tar.gz")
        try FileManager.default.moveItem(at: local, to: named)
        let target = root.appendingPathComponent(RemoteFileScripts.extractedName("proj.tar.gz")).path + "-x"
        let extracted = try sh(RemoteFileScripts.extract, input: named.path + "\n" + target + "\n")
        XCTAssertEqual(extracted.status, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: target + "/proj/src/x.txt"))
        XCTAssertEqual(try sh(RemoteFileScripts.extract, input: item.path + "\n" + target + "-y\n").status, 5)
        XCTAssertEqual(RemoteFileScripts.extractedName("a.tar.gz"), "a")
        XCTAssertTrue(RemoteFileScripts.isArchive("A.ZIP"))
        for script in [RemoteFileScripts.extract, RemoteFileScripts.pack, RemoteFileScripts.unpack] {
            XCTAssertFalse(script.source.contains("'") || script.source.contains("\\"))
        }
        XCTAssertLessThan(RemoteFileScripts.checksumWindows.command.count, RemoteScript.maximumCommandLength)
        XCTAssertLessThan(RemoteFileScripts.extractWindows.command.count, RemoteScript.maximumCommandLength)

        let back = try folder()
        try await LocalArchive.unpack(named, into: back)
        XCTAssertTrue(FileManager.default.fileExists(atPath: back.appendingPathComponent("proj/src/x.txt").path))
    }

    func testCSV() {
        let rows = CSVTable.parse("name,note\r\n\"Leo, Jr\",\"said \"\"hi\"\"\nthere\"\nb,\n")
        XCTAssertEqual(rows, [["name", "note"], ["Leo, Jr", "said \"hi\"\nthere"], ["b", ""]])
        XCTAssertEqual(CSVTable.parse("a;b;c\n1;2;3"), [["a", "b", "c"], ["1", "2", "3"]])
        XCTAssertEqual(CSVTable.parse("x\n1\n2\n3", limit: 2).count, 2)
    }
}
