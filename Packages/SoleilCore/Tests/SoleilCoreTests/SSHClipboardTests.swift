import XCTest
@testable import SoleilCore

final class SSHClipboardTests: XCTestCase {
    func testTextGoesOnceAndNeverBouncesBack() {
        var state = SSHClipboard.State()
        XCTAssertEqual(state.textToPush(changeCount: 5, types: ["public.utf8-plain-text"], text: "中文\n第二行"), "中文\n第二行")
        state.pushed("中文\n第二行", changeCount: 5)
        // Same copy, window comes forward again: nothing to send.
        XCTAssertNil(state.textToPush(changeCount: 5, types: [], text: "中文\n第二行"))
        // The server still has what we sent: nothing to write back.
        XCTAssertNil(state.takePulled(Data("中文\n第二行".utf8)))
        // Copied on the server.
        XCTAssertEqual(state.takePulled(Data("remote".utf8)), "remote")
        state.wrote(changeCount: 7)
        // What the bridge wrote is not sent back, and the same server text is not written twice.
        XCTAssertNil(state.textToPush(changeCount: 7, types: [], text: "remote"))
        XCTAssertNil(state.takePulled(Data("remote".utf8)))
    }

    func testAFailedPushIsTriedAgain() {
        var state = SSHClipboard.State()
        XCTAssertEqual(state.textToPush(changeCount: 3, types: [], text: "a"), "a")
        // Not confirmed: the next activation sends it again.
        XCTAssertEqual(state.textToPush(changeCount: 3, types: [], text: "a"), "a")
    }

    func testTheServersOldTextNeverReplacesTheMacPasteboard() throws {
        var state = SSHClipboard.State()
        // An image on the Mac: nothing to send; the first look at the server only records it.
        func probe(_ count: Int, _ text: String) throws -> SSHClipboard.Probe {
            try XCTUnwrap(SSHClipboard.Probe(Data("SOLEIL-CLIP-V1 \(count) 0\n\(text)".utf8)))
        }
        XCTAssertNil(state.textToPush(changeCount: 1, types: ["public.png"], text: nil))
        XCTAssertTrue(state.needsServerBaseline)
        XCTAssertEqual(state.take(try probe(1, "old")), .nothing)
        XCTAssertFalse(state.needsServerBaseline)
        // Leaving again without a copy on the server: the image stays.
        XCTAssertEqual(state.take(try probe(1, "old")), .nothing)
        XCTAssertEqual(state.take(try probe(2, "new")), .text("new"))
    }

    func testPrivateEmptyAndLargeTextsStayOnTheMac() {
        var state = SSHClipboard.State()
        XCTAssertNil(state.textToPush(changeCount: 1, types: ["org.nspasteboard.ConcealedType"], text: "secret"))
        XCTAssertNil(state.textToPush(changeCount: 2, types: [], text: ""))
        XCTAssertNil(state.textToPush(changeCount: 3, types: [], text: String(repeating: "a", count: SSHClipboard.textLimit + 1)))
        XCTAssertNil(state.takePulled(Data("x".utf8)))
        XCTAssertNil(state.takePulled(Data()))
    }

    func testProbeHeaderAndText() throws {
        let probe = try XCTUnwrap(SSHClipboard.Probe(Data("SOLEIL-CLIP-V1 42 0\n中文".utf8)))
        XCTAssertEqual(probe.changeCount, 42)
        XCTAssertEqual(probe.fileCount, 0)
        XCTAssertEqual(String(data: probe.text, encoding: .utf8), "中文")
        XCTAssertNil(SSHClipboard.Probe(Data("中文".utf8)))
        XCTAssertNil(SSHClipboard.Probe(Data("SOLEIL-CLIP-V1 x 0\n".utf8)))
        XCTAssertEqual(SSHClipboard.changeCount(Data("17\n".utf8)), 17)
    }

    func testFilesComeBackOnlyAfterTheServerPasteboardMoved() throws {
        var state = SSHClipboard.State()
        func probe(_ count: Int, files: Int, text: String = "") throws -> SSHClipboard.Probe {
            try XCTUnwrap(SSHClipboard.Probe(Data("SOLEIL-CLIP-V1 \(count) \(files)\n\(text)".utf8)))
        }
        // First look: files already there are only recorded.
        XCTAssertEqual(state.take(try probe(10, files: 1)), .nothing)
        XCTAssertFalse(state.needsServerBaseline)
        XCTAssertEqual(state.take(try probe(10, files: 1)), .nothing)
        XCTAssertEqual(state.take(try probe(11, files: 2)), .files)
        // Text copied on the server after files is new.
        XCTAssertEqual(state.take(try probe(12, files: 0, text: "a")), .text("a"))
        // Files the Mac sent are not fetched back.
        XCTAssertTrue(state.filesToPush(changeCount: 30, types: ["public.file-url"]))
        state.pushedFiles(changeCount: 30, serverChangeCount: 13)
        XCTAssertFalse(state.filesToPush(changeCount: 30, types: ["public.file-url"]))
        XCTAssertEqual(state.take(try probe(13, files: 1)), .nothing)
        XCTAssertFalse(state.filesToPush(changeCount: 31, types: ["org.nspasteboard.ConcealedType"]))
        state.skip(changeCount: 32)
        XCTAssertFalse(state.filesToPush(changeCount: 32, types: []))
    }

    func testServerTextAfterTheMacSentFilesComesBack() throws {
        func probe(_ count: Int, files: Int, text: String = "") throws -> SSHClipboard.Probe {
            try XCTUnwrap(SSHClipboard.Probe(Data("SOLEIL-CLIP-V1 \(count) \(files)\n\(text)".utf8)))
        }
        // The first thing in a session is the Mac sending files.
        var fresh = SSHClipboard.State()
        fresh.pushedFiles(changeCount: 5, serverChangeCount: 40)
        XCTAssertEqual(fresh.take(try probe(41, files: 0, text: "hello")), .text("hello"))
        // A text seen before, copied again on the server after files went there.
        var state = SSHClipboard.State()
        _ = state.take(try probe(1, files: 0, text: "hello"))
        state.pushedFiles(changeCount: 6, serverChangeCount: 2)
        XCTAssertEqual(state.take(try probe(3, files: 0, text: "hello")), .text("hello"))
    }

    func testPackingStopsAtTheLimitAndFollowsACopiedLink() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("pack-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let file = root.appendingPathComponent("数据.bin")
        try Data(count: 4096).write(to: file)
        let link = root.appendingPathComponent("链接")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        do {
            _ = try await ClipboardArchive.pack([file], limit: 1000)
            XCTFail("over the limit")
        } catch {
            XCTAssertEqual(error, .tooLarge)
        }
        let archive = try await ClipboardArchive.pack([link])
        let out = root.appendingPathComponent("out")
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let items = try await ClipboardArchive.unpack(archive, into: out)
        XCTAssertEqual(items.map(\.lastPathComponent), ["链接"])
        let values = try items[0].resourceValues(forKeys: [.isSymbolicLinkKey, .fileSizeKey])
        XCTAssertEqual(values.isSymbolicLink, false)
        XCTAssertEqual(values.fileSize, 4096)
    }

    func testScriptsAvoidQuotesFishWouldRead() {
        for script in [SSHClipboard.pushScript, SSHClipboard.pushFilesScript, SSHClipboard.pullScript,
                       SSHClipboard.pullFilesScript] {
            XCTAssertFalse(script.source.contains("'"))
            XCTAssertFalse(script.source.contains("\\"))
        }
    }

    /// The real scripts on this Mac, against a private pasteboard (never the user's).
    func testFilesRoundTripThroughThePasteboardScripts() async throws {
        let board = "SoleilTest-\(UUID().uuidString)"
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("clip-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let source = root.appendingPathComponent("src")
        try FileManager.default.createDirectory(at: source.appendingPathComponent("文件夹"), withIntermediateDirectories: true)
        try Data("一".utf8).write(to: source.appendingPathComponent("报告.md"))
        try Data("二".utf8).write(to: source.appendingPathComponent("文件夹/内.txt"))
        let home = root.appendingPathComponent("home")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)

        func sh(_ script: RemoteScript, input: Data? = nil) throws -> (Int32, Data) {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = ["-c", script.source]
            process.environment = ["HOME": home.path, "SOLEIL_PASTEBOARD": board, "PATH": "/usr/bin:/bin"]
            let out = Pipe(), feed = Pipe()
            process.standardOutput = out
            process.standardInput = feed
            process.standardError = FileHandle.nullDevice
            try process.run()
            try feed.fileHandleForWriting.write(contentsOf: input ?? Data())
            try feed.fileHandleForWriting.close()
            let data = out.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            return (process.terminationStatus, data)
        }

        // Mac → server: the archive lands in the server's cache and goes on its pasteboard.
        let archive = try await ClipboardArchive.pack([source.appendingPathComponent("报告.md"),
                                                       source.appendingPathComponent("文件夹")])
        let (pushed, count) = try sh(SSHClipboard.pushFilesScript, input: archive)
        XCTAssertEqual(pushed, 0)
        XCTAssertNotNil(SSHClipboard.changeCount(count))
        let (_, probed) = try sh(SSHClipboard.pullScript)
        let probe = try XCTUnwrap(SSHClipboard.Probe(probed))
        XCTAssertEqual(probe.fileCount, 2)
        XCTAssertEqual(probe.changeCount, SSHClipboard.changeCount(count))

        // Server → Mac: the same files come back as an archive.
        let (pulled, back) = try sh(SSHClipboard.pullFilesScript)
        XCTAssertEqual(pulled, 0)
        let folder = try ClipboardArchive.freshFolder(in: root.appendingPathComponent("local"))
        let items = try await ClipboardArchive.unpack(back, into: folder)
        XCTAssertEqual(items.map(\.lastPathComponent), ["报告.md", "文件夹"])
        XCTAssertEqual(try String(contentsOf: folder.appendingPathComponent("文件夹/内.txt"), encoding: .utf8), "二")
        NSPasteboardCleanup.release(board)
    }

    func testSSHClipboardTurnsTheRDPClipboardOffOnlyWhereItWorks() throws {
        var profile = ConnectionProfile()
        profile.host = "127.0.0.1"
        profile.devices.clipboardTransport = .ssh
        XCTAssertFalse(profile.usesSSHClipboard, "no SSH server")
        profile.tunnel.host = "mac"
        XCTAssertFalse(profile.usesSSHClipboard, "the RDP server is another machine")
        profile.host = "mac"
        XCTAssertTrue(profile.usesSSHClipboard, "system not known yet, tunnel off")
        profile.remote.system = .windows
        XCTAssertFalse(profile.usesSSHClipboard, "not a Mac")
        profile.remote.system = .macOS
        XCTAssertTrue(profile.usesSSHClipboard)
        profile.devices.clipboard = .off
        XCTAssertFalse(profile.usesSSHClipboard)

        let old = try JSONDecoder().decode(DeviceOptions.self, from: Data(#"{"clipboard":"toRemote"}"#.utf8))
        XCTAssertEqual(old.clipboardTransport, .rdp)
    }
}

import AppKit

private enum NSPasteboardCleanup {
    static func release(_ name: String) {
        NSPasteboard(name: NSPasteboard.Name(name)).releaseGlobally()
    }
}
