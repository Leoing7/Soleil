import Darwin
import XCTest
@testable import SoleilCore

final class RemoteEditTests: XCTestCase {
    private static let sftpServer = URL(fileURLWithPath: "/usr/libexec/sftp-server")

    private func makeDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-edit-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        let resolved = try XCTUnwrap(realpath(url.path, nil))
        defer { free(resolved) }
        return URL(fileURLWithPath: String(cString: resolved), isDirectory: true)
    }

    func testReplaceKeepsPermissionsAndRefusesStaleCopies() async throws {
        try XCTSkipUnless(FileManager.default.isExecutableFile(atPath: Self.sftpServer.path))
        let connection = SFTPConnection(arguments: [], executableURL: Self.sftpServer)
        try await connection.open(timeout: .seconds(10))
        defer { connection.close() }
        let client = connection.client
        XCTAssertTrue(client.extensions.contains(SFTPClient.posixRenameExtension))

        let remote = try makeDirectory()
        let local = try makeDirectory()
        let script = remote.appendingPathComponent("run.sh")
        try Data("echo old\n".utf8).write(to: script)
        try FileManager.default.setAttributes([.posixPermissions: 0o750], ofItemAtPath: script.path)
        let opened = RemoteEditBaseline(try await client.stat(script.path))

        let edited = local.appendingPathComponent("run.sh")
        try Data("echo new\n".utf8).write(to: edited)
        let after = try await client.replaceFile(script.path, with: edited, expected: opened)
        XCTAssertEqual(try String(contentsOf: script, encoding: .utf8), "echo new\n")
        XCTAssertEqual(after.permissions.map { $0 & 0o777 }, 0o750)
        XCTAssertEqual(after.size, 9)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: remote.path), ["run.sh"], "no part left")

        // Someone else saved meanwhile: the old baseline no longer matches.
        try Data("echo theirs, longer\n".utf8).write(to: script)
        do {
            _ = try await client.replaceFile(script.path, with: edited, expected: RemoteEditBaseline(after))
            XCTFail("should refuse")
        } catch {
            XCTAssertEqual(error as? RemoteEditError, .changedOnServer)
        }
        XCTAssertEqual(try String(contentsOf: script, encoding: .utf8), "echo theirs, longer\n")
        // "覆盖" replaces without a baseline.
        _ = try await client.replaceFile(script.path, with: edited, expected: nil)
        XCTAssertEqual(try String(contentsOf: script, encoding: .utf8), "echo new\n")
    }

    private func openClient() async throws -> (SFTPConnection, SFTPClient) {
        try XCTSkipUnless(FileManager.default.isExecutableFile(atPath: Self.sftpServer.path))
        let connection = SFTPConnection(arguments: [], executableURL: Self.sftpServer)
        try await connection.open(timeout: .seconds(10))
        return (connection, connection.client)
    }

    private func baseline(_ client: SFTPClient, _ url: URL) async throws -> RemoteEditBaseline {
        RemoteEditBaseline(try await client.stat(url.path), sha256: try sha256OfFile(url))
    }

    func testWithoutSafeReplaceTheOriginalIsNeverTouched() async throws {
        let (connection, client) = try await openClient()
        defer { connection.close() }
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let original = remote.appendingPathComponent("a.txt")
        try Data("original\n".utf8).write(to: original)
        let edited = local.appendingPathComponent("a.txt")
        try Data("edited\n".utf8).write(to: edited)
        let opened = try await baseline(client, original)
        do {
            _ = try await client.replaceFile(original.path, with: edited, expected: opened, safeReplace: false)
            XCTFail("should refuse")
        } catch {
            XCTAssertEqual(error as? RemoteEditError, .noSafeReplace)
        }
        XCTAssertEqual(try String(contentsOf: original, encoding: .utf8), "original\n")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: remote.path), ["a.txt"], "no part left")
        // A path that does not exist yet is created with the plain rename.
        let fresh = remote.appendingPathComponent("b.txt")
        _ = try await client.replaceFile(fresh.path, with: edited, expected: nil, safeReplace: false)
        XCTAssertEqual(try String(contentsOf: fresh, encoding: .utf8), "edited\n")
    }

    func testTenMiBFileSavesBackTwice() async throws {
        let (connection, client) = try await openClient()
        defer { connection.close() }
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let file = remote.appendingPathComponent("big.bin")
        var bytes = Data(count: 10 << 20)
        bytes.withUnsafeMutableBytes { raw in
            for i in stride(from: 0, to: raw.count, by: 4096) { raw[i] = UInt8(truncatingIfNeeded: i >> 12) }
        }
        try bytes.write(to: file)
        var current = try await baseline(client, file)
        let edited = local.appendingPathComponent("big.bin")
        for round in 1...2 {
            bytes[0] = UInt8(round)
            try bytes.write(to: edited)
            let after = try await client.replaceFile(file.path, with: edited, expected: current)
            current = RemoteEditBaseline(after, sha256: try sha256OfFile(edited))
            XCTAssertEqual(try Data(contentsOf: file), bytes)
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: remote.path), ["big.bin"])
    }

    func testSameSizeSameSecondChangeIsCaughtButATouchIsNot() async throws {
        let (connection, client) = try await openClient()
        defer { connection.close() }
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let file = remote.appendingPathComponent("notes.txt")
        try Data("aaaa\n".utf8).write(to: file)
        let opened = try await baseline(client, file)
        let stamp = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date)
        let edited = local.appendingPathComponent("notes.txt")
        try Data("mine\n".utf8).write(to: edited)

        // Same length, modification time put back to the same second.
        try Data("bbbb\n".utf8).write(to: file)
        try FileManager.default.setAttributes([.modificationDate: stamp], ofItemAtPath: file.path)
        let restamped = try await client.stat(file.path)
        XCTAssertTrue(opened.matches(restamped), "attributes alone cannot tell")
        do {
            _ = try await client.replaceFile(file.path, with: edited, expected: opened)
            XCTFail("should refuse")
        } catch {
            XCTAssertEqual(error as? RemoteEditError, .changedOnServer)
        }
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "bbbb\n")

        // Same content with a new modification time is not a conflict.
        try Data("aaaa\n".utf8).write(to: file)
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(60)],
                                              ofItemAtPath: file.path)
        _ = try await client.replaceFile(file.path, with: edited, expected: opened)
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "mine\n")
    }

    func testCopyTakesTheNextNameWhenAnotherSaveClaimsItFirst() async throws {
        let (connection, client) = try await openClient()
        defer { connection.close() }
        let remote = try makeDirectory()
        let local = try makeDirectory()
        try Data("original\n".utf8).write(to: remote.appendingPathComponent("r.txt"))
        let edited = local.appendingPathComponent("r.txt")
        try Data("mine\n".utf8).write(to: edited)
        let raced = Locked(false)
        let copy = try await client.createCopy(of: edited, in: remote.path, name: "r.txt") { candidate in
            // Another save takes the first free name between the check and the rename.
            guard raced.swap(true) == false else { return }
            try? Data("theirs\n".utf8).write(to: URL(fileURLWithPath: candidate))
        }
        XCTAssertEqual(RemotePath.lastComponent(copy.path), "r (3).txt")
        XCTAssertEqual(try String(contentsOf: remote.appendingPathComponent("r (2).txt"), encoding: .utf8), "theirs\n")
        XCTAssertEqual(try String(contentsOf: remote.appendingPathComponent("r (3).txt"), encoding: .utf8), "mine\n")
        XCTAssertEqual(try String(contentsOf: remote.appendingPathComponent("r.txt"), encoding: .utf8), "original\n")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: remote.path).sorted(),
                       ["r (2).txt", "r (3).txt", "r.txt"], "no part left")
    }

    func testUnsentChangesSurviveAFailedMoveAndARelaunch() throws {
        let cache = try makeDirectory()
        let edit = cache.appendingPathComponent(UUID().uuidString)
        let synced = cache.appendingPathComponent(UUID().uuidString)
        for folder in [edit, synced] {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        }
        try Data("unsent\n".utf8).write(to: edit.appendingPathComponent("doc.txt"))
        try Data("x".utf8).write(to: edit.appendingPathComponent(".send-doc.txt"))
        try Data("sent\n".utf8).write(to: synced.appendingPathComponent("old.txt"))
        RemoteEditCache.setUnsent(true, folder: edit)

        // The recovery folder cannot be created (a file is in the way): nothing unsent is lost.
        let blocked = try makeDirectory().appendingPathComponent("Downloads")
        try Data().write(to: blocked)
        XCTAssertEqual(RemoteEditCache.recoverLeftovers(in: cache, to: blocked), [])
        XCTAssertEqual(try String(contentsOf: edit.appendingPathComponent("doc.txt"), encoding: .utf8), "unsent\n")
        XCTAssertFalse(FileManager.default.fileExists(atPath: synced.path), "folders without changes go")

        // Next launch, the folder is usable again.
        let downloads = try makeDirectory()
        try Data("other\n".utf8).write(to: downloads.appendingPathComponent("doc.txt"))
        let recovered = RemoteEditCache.recoverLeftovers(in: cache, to: downloads)
        XCTAssertEqual(recovered.map(\.lastPathComponent), ["doc (2).txt"])
        XCTAssertEqual(try String(contentsOf: recovered[0], encoding: .utf8), "unsent\n")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: cache.path), [])
    }
}

private final class Locked<Value: Sendable>: @unchecked Sendable {
    private var value: Value
    private let lock = NSLock()
    init(_ value: Value) { self.value = value }
    func swap(_ new: Value) -> Value { lock.withLock { let old = value; value = new; return old } }
}
