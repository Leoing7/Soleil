import Darwin
import XCTest
@testable import SoleilCore

final class SFTPTests: XCTestCase {
    // MARK: Wire format

    func testAttributesRoundTrip() throws {
        let attributes = SFTPAttributes(size: 1 << 40, uid: 501, gid: 20, permissions: 0o100644,
                                        accessTime: 1_700_000_000, modificationTime: 1_700_000_001)
        var writer = SFTPWriter()
        writer.attributes(attributes)
        var reader = SFTPReader(writer.bytes)
        XCTAssertEqual(try reader.attributes(), attributes)
        XCTAssertTrue(reader.isAtEnd)
        XCTAssertTrue(attributes.isRegularFile)
        XCTAssertFalse(attributes.isDirectory)
    }

    func testParsesNameAndShortStatus() throws {
        var writer = SFTPWriter()
        writer.byte(SFTPPacketType.name.rawValue)
        writer.uint32(7)
        writer.uint32(1)
        writer.string("文档")
        writer.string("drwxr-xr-x 2 leo staff 64 Jan 1 00:00 文档")
        writer.attributes(SFTPAttributes(permissions: 0o040755))
        let (id, response) = try SFTPResponse.parse(writer.bytes)
        XCTAssertEqual(id, 7)
        guard case let .name(names) = response else { return XCTFail("\(response)") }
        XCTAssertEqual(names.first?.filename, "文档")
        XCTAssertTrue(names.first?.attributes.isDirectory == true)

        // STATUS without message and language tag (old servers).
        let (statusID, status) = try SFTPResponse.parse([101, 0, 0, 0, 9, 0, 0, 0, 2])
        XCTAssertEqual(statusID, 9)
        guard case .status(2, "") = status else { return XCTFail("\(status)") }

        XCTAssertThrowsError(try SFTPResponse.parse([102, 0, 0, 0, 1, 0, 0, 0, 9])) // handle cut short
    }

    func testLimitsFromServer() {
        XCTAssertEqual(SFTPClient.Limits.fromServer(maxRead: 261_120, maxWrite: 261_120),
                       .init(readLength: 261_120, writeLength: 261_120, outstandingRequests: 16))
        XCTAssertEqual(SFTPClient.Limits.fromServer(maxRead: 0, maxWrite: 1 << 30),
                       .init(readLength: 32_768, writeLength: 262_144, outstandingRequests: 16))
    }

    func testDescribesTextBeforeVersion() {
        let message = SFTPClient.describeBadLength(ArraySlice(Array("Welcome to box\nmore".utf8)), beforeVersion: true)
        XCTAssertTrue(message.contains("Welcome to box"), message)
        XCTAssertEqual(SFTPClient.describeBadLength([0xFF, 0xFF, 0xFF, 0xFF], beforeVersion: false), "数据包长度无效")
    }

    // MARK: Paths

    func testRemotePaths() {
        XCTAssertEqual(RemotePath.join("/home/leo", "a.txt"), "/home/leo/a.txt")
        XCTAssertEqual(RemotePath.join("/", "etc"), "/etc")
        XCTAssertEqual(RemotePath.parent(of: "/home/leo/"), "/home")
        XCTAssertEqual(RemotePath.parent(of: "/home"), "/")
        XCTAssertEqual(RemotePath.parent(of: "/"), "/")
        XCTAssertEqual(RemotePath.parent(of: "/C:/Users"), "/C:")
        XCTAssertEqual(RemotePath.lastComponent("/home/leo/"), "leo")
        XCTAssertEqual(RemotePath.lastComponent("/"), "/")
        XCTAssertEqual(RemotePath.breadcrumbs("/home/leo").map(\.path), ["/", "/home", "/home/leo"])
        XCTAssertEqual(RemotePath.breadcrumbs("/").map(\.name), ["/"])
    }

    func testSafeNames() {
        for bad in ["", ".", "..", "a/b", "../x", "a\0b", "a\nb"] {
            XCTAssertFalse(RemotePath.isSafeName(bad), bad)
        }
        for good in ["a", ".bashrc", "报告 2024.pdf", "a..b", "C:"] {
            XCTAssertTrue(RemotePath.isSafeName(good), good)
        }
    }

    func testNumberedNames() {
        XCTAssertEqual(RemotePath.numberedName("report.pdf", 2), "report (2).pdf")
        XCTAssertEqual(RemotePath.numberedName("a.tar.gz", 3), "a (3).tar.gz")
        XCTAssertEqual(RemotePath.numberedName(".zshrc", 2), ".zshrc (2)")
        XCTAssertEqual(RemotePath.numberedName("Makefile", 2), "Makefile (2)")
        let taken: Set<String> = ["/d/x.txt", "/d/x (2).txt"]
        XCTAssertEqual(TransferPlan.freeLocalURL(in: URL(fileURLWithPath: "/d"), name: "x.txt",
                                                 exists: { taken.contains($0.path) }).path, "/d/x (3).txt")
    }

    func testRemoteFilePermissionsText() {
        let file = RemoteFile(name: "a", path: "/a", kind: .directory, permissions: 0o040750)
        XCTAssertEqual(file.permissionsText, "drwxr-x---")
        XCTAssertEqual(RemoteFile.kind(of: SFTPAttributes(), longname: "lrwxr-xr-x 1 a b 3 x -> y"), .symlink)
    }

    // MARK: ssh command

    func testSFTPArgumentsOwnLogin() {
        let options = SSHTunnelOptions(host: "192.168.50.198", port: 2222, username: "maple",
                                       authentication: .password, jumpHosts: "me@bastion")
        XCTAssertEqual(SSHTunnelCommand.sftpArguments(for: options), [
            "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ConnectTimeout=15",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "ControlMaster=no",
            "-o", "BatchMode=no", "-o", "PubkeyAuthentication=no",
            "-o", "PreferredAuthentications=password,keyboard-interactive", "-o", "NumberOfPasswordPrompts=1",
            "-p", "2222", "-l", "maple", "-J", "me@bastion",
            "-s", "192.168.50.198", "sftp",
        ])
    }

    func testSFTPArgumentsReuseTunnel() {
        let options = SSHTunnelOptions(enabled: true, host: "mini", authentication: .password)
        let args = SSHTunnelCommand.sftpArguments(for: options, reusing: "/tmp/soleil-ssh-x/c")
        XCTAssertTrue(args.contains("ControlPath=/tmp/soleil-ssh-x/c"))
        XCTAssertTrue(args.contains("BatchMode=yes"))
        XCTAssertFalse(args.contains("BatchMode=no"), "never asks for a password on the shared login")
        XCTAssertEqual(Array(args.suffix(3)), ["-s", "mini", "sftp"])
    }

    func testSSHServerWithoutTunnelIsValidated() {
        XCTAssertEqual(SSHTunnelOptions(host: "a b").validationIssues(), [.invalidSSHField("SSH 主机")])
        XCTAssertTrue(SSHTunnelOptions(host: "mini").isConfigured)
        XCTAssertFalse(SSHTunnelOptions(host: " ").isConfigured)
    }

    func testConnectErrorMapping() {
        let refused = SFTPConnectError.exited(status: 255, stderr: ["x@y: Permission denied (password)."])
        XCTAssertTrue(refused.failure(server: "x@y").passwordRejected)
        let noSubsystem = SFTPConnectError.exited(status: 255, stderr: ["subsystem request failed on channel 0"])
        XCTAssertEqual(noSubsystem.failure(server: "x@y").title, "SFTP 连接没有建立")
        XCTAssertTrue(noSubsystem.failure(server: "x@y").detail.contains("Subsystem sftp"))
    }

    // MARK: Transfer folder

    func testTransferFolder() throws {
        XCTAssertEqual(TransferFolder.folderName(for: "Mac mini"), "Mac mini")
        XCTAssertEqual(TransferFolder.folderName(for: "a/b:c,d"), "a_b_c_d")
        XCTAssertEqual(TransferFolder.folderName(for: "..hidden"), "hidden")
        XCTAssertEqual(TransferFolder.folderName(for: "  "), "连接")
        var profile = ConnectionProfile(name: "书房", host: "h", username: "u")
        XCTAssertEqual(TransferFolder.url(for: profile, home: URL(fileURLWithPath: "/Users/leo")).path,
                       "/Users/leo/Downloads/Soleil/书房")

        profile.devices.transferFolder = true
        let args = try FreeRDPArgBuilder().previewArguments(for: profile)
        XCTAssertTrue(args.contains { $0.hasPrefix("/drive:Soleil,") && $0.hasSuffix("/Downloads/Soleil/书房") }, "\(args)")

        profile.devices.shareFolders = true
        profile.devices.folders = [SharedFolder(name: "soleil", path: "/tmp")]
        XCTAssertTrue(profile.validationIssues().contains(.duplicateFolderName("Soleil")))

        let decoded = try JSONDecoder().decode(DeviceOptions.self, from: Data("{}".utf8))
        XCTAssertFalse(decoded.transferFolder)
    }

    // MARK: Against OpenSSH's sftp-server

    private static let sftpServer = URL(fileURLWithPath: "/usr/libexec/sftp-server")

    private func connect() async throws -> SFTPConnection {
        try XCTSkipUnless(FileManager.default.isExecutableFile(atPath: Self.sftpServer.path))
        let connection = SFTPConnection(arguments: [], executableURL: Self.sftpServer)
        try await connection.open(timeout: .seconds(10))
        return connection
    }

    private func makeDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-sftp-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        // The server's realpath gives /private/var/…, Foundation's resolving gives /var/….
        let resolved = try XCTUnwrap(realpath(url.path, nil))
        defer { free(resolved) }
        return URL(fileURLWithPath: String(cString: resolved), isDirectory: true)
    }

    private func randomData(_ count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        arc4random_buf(&bytes, count)
        return Data(bytes)
    }

    private func visibleNames(_ url: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: url.path).filter { !$0.hasPrefix(".") }.sorted()
    }

    func testBrowseAndEdit() async throws {
        let connection = try await connect()
        defer { connection.close() }
        let client = connection.client
        XCTAssertTrue(client.extensions.contains("limits@openssh.com"))
        XCTAssertGreaterThan(client.limits.readLength, 32 * 1024)

        let root = try makeDirectory()
        try Data("hello".utf8).write(to: root.appendingPathComponent("a.txt"))
        try FileManager.default.createDirectory(at: root.appendingPathComponent("sub"), withIntermediateDirectories: false)
        try FileManager.default.createSymbolicLink(atPath: root.appendingPathComponent("link").path,
                                                   withDestinationPath: "sub")

        let resolved = try await client.realPath(root.path + "/sub/..")
        XCTAssertEqual(resolved, root.path)
        let files = try await client.files(in: root.path).sorted { $0.name < $1.name }
        XCTAssertEqual(files.map(\.name), ["a.txt", "link", "sub"])
        XCTAssertEqual(files[0].size, 5)
        XCTAssertEqual(files[0].kind, .file)
        XCTAssertEqual(files[1].kind, .symlink)
        XCTAssertTrue(files[1].isDirectoryLike)
        XCTAssertTrue(files[2].isDirectoryLike)

        let newFolder = RemotePath.join(root.path, "新建文件夹")
        try await client.makeDirectory(newFolder)
        try await client.rename(RemotePath.join(root.path, "a.txt"), to: RemotePath.join(newFolder, "b.txt"))
        let free = try await client.freePath(in: newFolder, name: "b.txt")
        XCTAssertEqual(free, RemotePath.join(newFolder, "b (2).txt"))
        do {
            _ = try await client.stat(RemotePath.join(root.path, "a.txt"))
            XCTFail("moved away")
        } catch let error as SFTPError {
            XCTAssertTrue(error.isNoSuchFile)
            XCTAssertEqual(error.localizedDescription.hasPrefix("文件或文件夹不存在"), true)
        }

        // Deleting the symlink keeps its target.
        try await client.removeTree(RemotePath.join(root.path, "link"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent("sub").path))
        try await client.removeTree(newFolder)
        XCTAssertEqual(try visibleNames(root), ["sub"])
    }

    func testDownloadFileAndFolder() async throws {
        let connection = try await connect()
        defer { connection.close() }
        let client = connection.client
        let remote = try makeDirectory()
        let local = try makeDirectory()

        let big = randomData(3 * 1024 * 1024 + 123)
        try big.write(to: remote.appendingPathComponent("big.bin"))
        let tree = remote.appendingPathComponent("tree")
        try FileManager.default.createDirectory(at: tree.appendingPathComponent("deep/er"), withIntermediateDirectories: true)
        try Data().write(to: tree.appendingPathComponent("empty"))
        try Data("x".utf8).write(to: tree.appendingPathComponent("deep/er/x.txt"))
        try FileManager.default.createSymbolicLink(atPath: tree.appendingPathComponent("loop").path,
                                                   withDestinationPath: "..")

        let files = try await client.files(in: remote.path)
        let bigFile = try XCTUnwrap(files.first { $0.name == "big.bin" })
        let plan = try await client.downloadPlan(for: bigFile)
        XCTAssertEqual(plan.totalBytes, UInt64(big.count))
        let meter = TransferMeter()
        let first = try await client.download(plan, named: bigFile.name, into: local, meter: meter)
        let second = try await client.download(plan, named: bigFile.name, into: local, meter: TransferMeter())
        XCTAssertEqual(first.lastPathComponent, "big.bin")
        XCTAssertEqual(second.lastPathComponent, "big (2).bin")
        XCTAssertEqual(try Data(contentsOf: first), big)
        XCTAssertEqual(meter.bytes, UInt64(big.count))
        XCTAssertEqual(meter.files, 1)
        XCTAssertNotNil(try first.resourceValues(forKeys: [.quarantinePropertiesKey]).quarantineProperties)

        let treeFile = try XCTUnwrap(files.first { $0.name == "tree" })
        let treePlan = try await client.downloadPlan(for: treeFile)
        XCTAssertEqual(treePlan.fileCount, 2)
        XCTAssertEqual(treePlan.skipped, 1, "the symlink is not followed")
        let copied = try await client.download(treePlan, named: "tree", into: local, meter: TransferMeter())
        XCTAssertEqual(try String(contentsOf: copied.appendingPathComponent("deep/er/x.txt"), encoding: .utf8), "x")
        XCTAssertTrue(FileManager.default.fileExists(atPath: copied.appendingPathComponent("empty").path))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: local.path).sorted(),
                       ["big (2).bin", "big.bin", "tree"], "no part files left")
    }

    func testUploadFileAndFolder() async throws {
        let connection = try await connect()
        defer { connection.close() }
        let client = connection.client
        let remote = try makeDirectory()
        let local = try makeDirectory()

        let big = randomData(2 * 1024 * 1024 + 7)
        let bigURL = local.appendingPathComponent("photo.jpg")
        try big.write(to: bigURL)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_600_000_000)],
                                              ofItemAtPath: bigURL.path)
        let folder = local.appendingPathComponent("项目")
        try FileManager.default.createDirectory(at: folder.appendingPathComponent("src"), withIntermediateDirectories: true)
        try Data("main".utf8).write(to: folder.appendingPathComponent("src/main.swift"))
        try Data().write(to: folder.appendingPathComponent(".DS_Store"))
        try FileManager.default.createSymbolicLink(atPath: folder.appendingPathComponent("up").path,
                                                   withDestinationPath: "..")

        let meter = TransferMeter()
        let uploaded = try await client.upload(try TransferPlan.upload(bigURL), named: "photo.jpg",
                                               into: remote.path, meter: meter)
        XCTAssertEqual(uploaded, remote.appendingPathComponent("photo.jpg").path)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: uploaded)), big)
        XCTAssertEqual(meter.bytes, UInt64(big.count))
        let modified = try FileManager.default.attributesOfItem(atPath: uploaded)[.modificationDate] as? Date
        XCTAssertEqual(modified?.timeIntervalSince1970, 1_600_000_000)

        let again = try await client.upload(try TransferPlan.upload(bigURL), named: "photo.jpg",
                                            into: remote.path, meter: TransferMeter())
        XCTAssertEqual(RemotePath.lastComponent(again), "photo (2).jpg")

        let folderPlan = try TransferPlan.upload(folder)
        XCTAssertEqual(folderPlan.skipped, 1)
        XCTAssertEqual(folderPlan.items.map(\.relativePath), ["", "src", "src/main.swift"])
        let folderPath = try await client.upload(folderPlan, named: "项目", into: remote.path, meter: TransferMeter())
        XCTAssertEqual(try String(contentsOfFile: folderPath + "/src/main.swift", encoding: .utf8), "main")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: remote.path).sorted(),
                       ["photo (2).jpg", "photo.jpg", "项目"], "no part files left")
    }

    func testCancelledDownloadLeavesNothing() async throws {
        let connection = try await connect()
        defer { connection.close() }
        let client = connection.client
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let size = 256 * 1024 * 1024
        // A sparse file: big, but cheap to create.
        let fd = Darwin.open(remote.appendingPathComponent("huge.bin").path, O_WRONLY | O_CREAT, 0o644)
        XCTAssertEqual(ftruncate(fd, off_t(size)), 0)
        Darwin.close(fd)

        let listing = try await client.files(in: remote.path)
        let file = try XCTUnwrap(listing.first)
        let plan = try await client.downloadPlan(for: file)
        let meter = TransferMeter()
        let task = Task { try await client.download(plan, named: file.name, into: local, meter: meter) }
        while meter.bytes == 0 { try await Task.sleep(for: .milliseconds(5)) }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("should be cancelled")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
        XCTAssertLessThan(meter.bytes, UInt64(size))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: local.path), [])
        // The connection is still usable afterwards.
        let after = try await client.files(in: remote.path)
        XCTAssertEqual(after.count, 1)
    }

    func testConnectionFailures() async throws {
        let exits = SFTPConnection(arguments: ["-c", "echo 'u@h: Permission denied (password).' >&2; exit 255"],
                                   executableURL: URL(fileURLWithPath: "/bin/sh"))
        do {
            try await exits.open(timeout: .seconds(10))
            XCTFail("should fail")
        } catch {
            guard case let .exited(status, stderr) = error else { return XCTFail("\(error)") }
            XCTAssertEqual(status, 255)
            XCTAssertEqual(stderr.last, "u@h: Permission denied (password).")
        }

        try XCTSkipUnless(FileManager.default.isExecutableFile(atPath: Self.sftpServer.path))
        let noisy = SFTPConnection(arguments: ["-c", "echo 'Welcome!'; exec /usr/libexec/sftp-server"],
                                   executableURL: URL(fileURLWithPath: "/bin/sh"))
        do {
            try await noisy.open(timeout: .seconds(10))
            XCTFail("should fail")
        } catch {
            guard case let .handshakeFailed(.protocolViolation(message), _) = error else { return XCTFail("\(error)") }
            XCTAssertTrue(message.contains("Welcome!"), message)
        }

        let silent = SFTPConnection(arguments: ["-c", "sleep 30; true"], executableURL: URL(fileURLWithPath: "/bin/sh"))
        do {
            try await silent.open(timeout: .milliseconds(300))
            XCTFail("should time out")
        } catch {
            guard case .timedOut = error else { return XCTFail("\(error)") }
        }
    }
}
