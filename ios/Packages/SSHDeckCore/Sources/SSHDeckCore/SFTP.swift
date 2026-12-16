import Foundation
import NIOCore

public struct SFTPEntry: Codable, Equatable, Sendable {
    public let name: String
    public let type: String
    public let size: UInt64?
    public let mtime: UInt32?
    public let mode: UInt32?
}

public struct SFTPListing: Codable, Equatable, Sendable {
    public let path: String
    public let entries: [SFTPEntry]
}

public struct SFTPText: Codable, Equatable, Sendable {
    public let text: String
    public let truncated: Bool
}

public struct SFTPImage: Codable, Sendable {
    public let mime: String
    public let base64: String
}

public enum SFTPError: LocalizedError, Equatable, Sendable {
    case invalidPath, notText, notImage, incompatibleVersion, status(UInt32)

    public var errorDescription: String? {
        switch self {
        case .invalidPath: "远端路径无效"
        case .notText: "此文件无法作为 UTF-8 文本预览"
        case .notImage: "此文件无法作为 PNG、JPEG、GIF 或 WebP 预览"
        case .incompatibleVersion: "远端 SFTP 版本不兼容"
        case .status(let code):
            switch code {
            case 2: "远端文件或目录不存在"
            case 3: "远端拒绝访问文件或目录"
            case 8: "服务器不支持该 SFTP 操作"
            default: "远端 SFTP 操作失败（\(code)）"
            }
        }
    }
}

public extension SSHConnection {
    func listFiles(at path: String? = nil) async throws -> SFTPListing {
        let stream = try await open([.subsystem("sftp")])
        defer { stream.close() }
        let timer = stream.channel.eventLoop.scheduleTask(in: .seconds(20)) { stream.close() }
        defer { timer.cancel() }
        var wire = try await SFTPWire(stream)
        return try await wire.list(path ?? ".")
    }

    func readText(at path: String) async throws -> SFTPText {
        let file = try await readFile(at: path, limit: 256 * 1024)
        if file.data.contains(0) { throw SFTPError.notText }
        if let message = String(data: file.data, encoding: .utf8) {
            return SFTPText(text: message, truncated: file.truncated)
        }
        if file.truncated {
            for count in 1...3 where file.data.count >= count {
                if let message = String(data: file.data.dropLast(count), encoding: .utf8) {
                    return SFTPText(text: message, truncated: true)
                }
            }
        }
        throw SFTPError.notText
    }

    func readImage(at path: String) async throws -> SFTPImage {
        let file = try await readFile(at: path, limit: 4 * 1024 * 1024)
        guard !file.truncated else { throw SSHFailure.outputTooLarge }
        let mime: String
        if file.data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) { mime = "image/png" }
        else if file.data.starts(with: [255, 216, 255]) { mime = "image/jpeg" }
        else if file.data.starts(with: "GIF87a".utf8) || file.data.starts(with: "GIF89a".utf8) { mime = "image/gif" }
        else if file.data.starts(with: "RIFF".utf8) && file.data.dropFirst(8).starts(with: "WEBP".utf8) { mime = "image/webp" }
        else { throw SFTPError.notImage }
        return SFTPImage(mime: mime, base64: file.data.base64EncodedString())
    }

    func writeText(_ text: String, at path: String) async throws {
        guard text.utf8.count <= 256 * 1024 else { throw SSHFailure.outputTooLarge }
        let stream = try await open([.subsystem("sftp")])
        defer { stream.close() }
        let timer = stream.channel.eventLoop.scheduleTask(in: .seconds(20)) { stream.close() }
        defer { timer.cancel() }
        var wire = try await SFTPWire(stream)
        try await wire.write(Data(text.utf8), path: path)
    }

    private func readFile(at path: String, limit: Int) async throws -> (data: Data, truncated: Bool) {
        let stream = try await open([.subsystem("sftp")])
        defer { stream.close() }
        let timer = stream.channel.eventLoop.scheduleTask(in: .seconds(20)) { stream.close() }
        defer { timer.cancel() }
        var wire = try await SFTPWire(stream)
        return try await wire.read(path, limit: limit)
    }
}

// SFTP v3 runs as an SSH subsystem. Each operation owns its channel and one request at a time.
private struct SFTPWire {
    private let stream: SSHStream
    private var events: AsyncThrowingStream<SSHOutput, any Error>.AsyncIterator
    private var inbound = ByteBuffer()
    private var sequence: UInt32 = 0
    private var posixRename = false
    private static let block = 32 * 1024
    private static let maxPacket = 1024 * 1024

    init(_ stream: SSHStream) async throws {
        self.stream = stream
        self.events = stream.output.makeAsyncIterator()
        var initMessage = ByteBuffer()
        initMessage.writeInteger(UInt8(1))
        initMessage.writeInteger(UInt32(3))
        try await send(initMessage)
        var reply = try await packet()
        guard reply.readInteger(as: UInt8.self) == 2,
              reply.readInteger(as: UInt32.self) == 3 else { throw SFTPError.incompatibleVersion }
        while reply.readableBytes > 0 {
            let name = try reply.sftpText()
            let version = try reply.sftpText()
            if name == "posix-rename@openssh.com" && version == "1" { posixRename = true }
        }
    }

    mutating func list(_ path: String) async throws -> SFTPListing {
        try Self.validatePath(path)
        let absolute = try await realPath(path)
        let handle = try await handle(11) { $0.sftpField(absolute.utf8) }
        var entries: [SFTPEntry] = []
        do {
            while true {
                var reply = try await request(12) { $0.sftpField(handle) }
                if reply.type == 101 {
                    let code = try reply.fields.sftpUInt32()
                    guard code == 1 else { throw SFTPError.status(code) }
                    break
                }
                guard reply.type == 104 else { throw SSHFailure.invalidData }
                let count = try reply.fields.sftpUInt32()
                guard count > 0, count <= 4096, entries.count + Int(count) <= 4096 else { throw SSHFailure.outputTooLarge }
                for _ in 0..<count {
                    let name = try reply.fields.sftpText()
                    _ = try reply.fields.sftpField()
                    let attrs = try reply.fields.sftpAttributes()
                    guard name != ".", name != ".." else { continue }
                    guard !name.isEmpty, name.utf8.count <= 1024, !name.contains("/"), !name.contains("\0") else {
                        throw SSHFailure.invalidData
                    }
                    entries.append(SFTPEntry(name: name, type: attrs.type, size: attrs.size, mtime: attrs.mtime, mode: attrs.mode))
                }
            }
        } catch {
            try? await close(handle)
            throw error
        }
        try await close(handle)
        return SFTPListing(path: absolute, entries: entries.sorted { a, b in
            if a.type == "d", b.type != "d" { return true }
            if b.type == "d", a.type != "d" { return false }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        })
    }

    mutating func read(_ path: String, limit: Int) async throws -> (data: Data, truncated: Bool) {
        try Self.validatePath(path)
        let handle = try await open(path, flags: 1)
        var bytes = Data()
        do {
            while bytes.count <= limit {
                let offset = UInt64(bytes.count)
                let length = min(Self.block, limit - bytes.count + 1)
                var reply = try await request(5) {
                    $0.sftpField(handle)
                    $0.writeInteger(offset)
                    $0.writeInteger(UInt32(length))
                }
                if reply.type == 101 {
                    let code = try reply.fields.sftpUInt32()
                    guard code == 1 else { throw SFTPError.status(code) }
                    break
                }
                guard reply.type == 103 else { throw SSHFailure.invalidData }
                let data = try reply.fields.sftpField()
                guard !data.isEmpty, data.count <= length else { throw SSHFailure.invalidData }
                bytes.append(contentsOf: data)
            }
        } catch {
            try? await close(handle)
            throw error
        }
        try await close(handle)
        return (bytes.prefix(limit), bytes.count > limit)
    }

    mutating func write(_ bytes: Data, path: String) async throws {
        try Self.validatePath(path)
        guard let filename = path.split(separator: "/").last, filename != ".", filename != "..", !path.hasSuffix("/")
        else { throw SFTPError.invalidPath }
        let prefix = path.lastIndex(of: "/").map { String(path[...$0]) } ?? ""
        let staging = prefix + ".sshdeck-\(UUID().uuidString).tmp"
        let handle = try await open(staging, flags: 2 | 8 | 16 | 32)
        do {
            do {
                for start in stride(from: 0, to: bytes.count, by: Self.block) {
                    let chunk = bytes.dropFirst(start).prefix(Self.block)
                    try await status(6) {
                        $0.sftpField(handle)
                        $0.writeInteger(UInt64(start))
                        $0.sftpField(chunk)
                    }
                }
            } catch {
                try? await close(handle)
                throw error
            }
            try await close(handle)
            if posixRename {
                try await status(200) {
                    $0.sftpField("posix-rename@openssh.com".utf8)
                    $0.sftpField(staging.utf8)
                    $0.sftpField(path.utf8)
                }
            } else {
                try await status(18) { $0.sftpField(staging.utf8); $0.sftpField(path.utf8) }
            }
        } catch {
            try? await status(13) { $0.sftpField(staging.utf8) }
            throw error
        }
    }

    private static func validatePath(_ path: String) throws {
        guard !path.isEmpty, path.utf8.count <= 4096, !path.contains("\0") else { throw SFTPError.invalidPath }
    }

    private mutating func realPath(_ path: String) async throws -> String {
        var reply = try await request(16) { $0.sftpField(path.utf8) }
        if reply.type == 101 { throw SFTPError.status(try reply.fields.sftpUInt32()) }
        guard reply.type == 104, try reply.fields.sftpUInt32() == 1 else { throw SSHFailure.invalidData }
        let name = try reply.fields.sftpText()
        try Self.validatePath(name)
        return name
    }

    private mutating func open(_ path: String, flags: UInt32) async throws -> [UInt8] {
        try await handle(3) {
            $0.sftpField(path.utf8)
            $0.writeInteger(flags)
            $0.writeInteger(UInt32(0)) // Empty attribute set.
        }
    }

    private mutating func handle(_ type: UInt8, fields: (inout ByteBuffer) -> Void) async throws -> [UInt8] {
        var reply = try await request(type, fields)
        if reply.type == 101 { throw SFTPError.status(try reply.fields.sftpUInt32()) }
        guard reply.type == 102 else { throw SSHFailure.invalidData }
        let handle = try reply.fields.sftpField()
        guard !handle.isEmpty, handle.count <= 256 else { throw SSHFailure.invalidData }
        return handle
    }

    private mutating func close(_ handle: [UInt8]) async throws {
        try await status(4) { $0.sftpField(handle) }
    }

    private mutating func status(_ type: UInt8, _ fields: (inout ByteBuffer) -> Void) async throws {
        var reply = try await request(type, fields)
        guard reply.type == 101 else { throw SSHFailure.invalidData }
        let code = try reply.fields.sftpUInt32()
        guard code == 0 else { throw SFTPError.status(code) }
    }

    private mutating func request(_ type: UInt8, _ fields: (inout ByteBuffer) -> Void) async throws -> (type: UInt8, fields: ByteBuffer) {
        try Task.checkCancellation()
        sequence += 1
        var message = ByteBuffer()
        message.writeInteger(type)
        message.writeInteger(sequence)
        fields(&message)
        try await send(message)
        var reply = try await packet()
        guard let type = reply.readInteger(as: UInt8.self),
              reply.readInteger(as: UInt32.self) == sequence else { throw SSHFailure.invalidData }
        return (type, reply)
    }

    private func send(_ message: ByteBuffer) async throws {
        var output = ByteBuffer()
        output.writeInteger(UInt32(message.readableBytes))
        output.writeImmutableBuffer(message)
        try await stream.write(Data(output.readableBytesView))
    }

    private mutating func packet() async throws -> ByteBuffer {
        while true {
            if let count = inbound.getInteger(at: inbound.readerIndex, as: UInt32.self) {
                guard count > 0, count <= Self.maxPacket else { throw SSHFailure.invalidData }
                if inbound.readableBytes >= 4 + Int(count) {
                    inbound.moveReaderIndex(forwardBy: 4)
                    guard let result = inbound.readSlice(length: Int(count)) else { throw SSHFailure.invalidData }
                    if inbound.readerIndex > Self.block { inbound.discardReadBytes() }
                    return result
                }
            }
            guard let event = try await events.next() else { throw SSHFailure.closed }
            if case .bytes(let bytes) = event { inbound.writeBytes(bytes) }
        }
    }
}

private extension ByteBuffer {
    mutating func sftpField(_ bytes: some Collection<UInt8>) {
        writeInteger(UInt32(bytes.count))
        writeBytes(bytes)
    }

    mutating func sftpField() throws -> [UInt8] {
        let count = Int(try sftpUInt32())
        guard let bytes = readBytes(length: count) else { throw SSHFailure.invalidData }
        return bytes
    }

    mutating func sftpText() throws -> String {
        guard let value = String(bytes: try sftpField(), encoding: .utf8) else { throw SSHFailure.invalidData }
        return value
    }

    mutating func sftpUInt32() throws -> UInt32 {
        guard let value = readInteger(as: UInt32.self) else { throw SSHFailure.invalidData }
        return value
    }

    mutating func sftpAttributes() throws -> (size: UInt64?, mode: UInt32?, mtime: UInt32?, type: String) {
        let flags = try sftpUInt32()
        var size: UInt64?
        var mode: UInt32?
        var mtime: UInt32?
        if flags & 1 != 0 {
            guard let value = readInteger(as: UInt64.self) else { throw SSHFailure.invalidData }
            size = value
        }
        if flags & 2 != 0 { _ = try sftpUInt32(); _ = try sftpUInt32() }
        if flags & 4 != 0 { mode = try sftpUInt32() }
        if flags & 8 != 0 { _ = try sftpUInt32(); mtime = try sftpUInt32() }
        if flags & 0x80000000 != 0 {
            let extra = try sftpUInt32()
            guard extra <= 64 else { throw SSHFailure.invalidData }
            for _ in 0..<extra { _ = try sftpField(); _ = try sftpField() }
        }
        let kind: String
        switch (mode ?? 0) & 0o170000 {
        case 0o040000: kind = "d"
        case 0o120000: kind = "l"
        default: kind = "-"
        }
        return (size, mode, mtime, kind)
    }
}
