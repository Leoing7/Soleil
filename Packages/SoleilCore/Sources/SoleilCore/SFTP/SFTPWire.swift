import Foundation

/// SFTP version 3 (draft-ietf-secsh-filexfer-02), the version OpenSSH and
/// Windows OpenSSH speak.
enum SFTPPacketType: UInt8 {
    case initialize = 1
    case version = 2
    case open = 3
    case close = 4
    case read = 5
    case write = 6
    case lstat = 7
    case fstat = 8
    case setstat = 9
    case fsetstat = 10
    case opendir = 11
    case readdir = 12
    case remove = 13
    case mkdir = 14
    case rmdir = 15
    case realpath = 16
    case stat = 17
    case rename = 18
    case status = 101
    case handle = 102
    case data = 103
    case name = 104
    case attrs = 105
    case extended = 200
    case extendedReply = 201
}

/// `SSH_FXF_*` open flags.
public struct SFTPOpenFlags: OptionSet, Sendable {
    public let rawValue: UInt32
    public init(rawValue: UInt32) { self.rawValue = rawValue }

    public static let read = SFTPOpenFlags(rawValue: 0x01)
    public static let write = SFTPOpenFlags(rawValue: 0x02)
    public static let append = SFTPOpenFlags(rawValue: 0x04)
    public static let create = SFTPOpenFlags(rawValue: 0x08)
    public static let truncate = SFTPOpenFlags(rawValue: 0x10)
    public static let exclusive = SFTPOpenFlags(rawValue: 0x20)
}

public enum SFTPError: Error, Equatable, Sendable, LocalizedError {
    /// The server refused a request (`SSH_FXP_STATUS` other than OK).
    case server(code: UInt32, message: String)
    /// The SSH connection or the sftp subsystem ended.
    case connectionClosed
    /// The server sent something that is not SFTP.
    case protocolViolation(String)

    public static let eofCode: UInt32 = 1
    public static let noSuchFileCode: UInt32 = 2
    public static let permissionDeniedCode: UInt32 = 3
    public static let failureCode: UInt32 = 4
    public static let unsupportedCode: UInt32 = 8

    public var isNoSuchFile: Bool {
        if case .server(Self.noSuchFileCode, _) = self { return true }
        return false
    }

    public var errorDescription: String? {
        switch self {
        case let .server(code, message):
            let detail = message.trimmingCharacters(in: .whitespacesAndNewlines)
            let base: String
            switch code {
            case Self.noSuchFileCode: base = "文件或文件夹不存在"
            case Self.permissionDeniedCode: base = "没有权限"
            case Self.unsupportedCode: base = "服务器不支持这个操作"
            default: base = "服务器拒绝了这个操作"
            }
            return detail.isEmpty || detail.lowercased() == "failure" ? base : "\(base)（\(detail)）"
        case .connectionClosed:
            return "SFTP 连接已断开"
        case let .protocolViolation(reason):
            return "SFTP 数据有误：\(reason)"
        }
    }
}

/// File attributes (`ATTRS`). Fields the server did not send are nil.
public struct SFTPAttributes: Equatable, Sendable {
    static let sizeFlag: UInt32 = 0x01
    static let uidGIDFlag: UInt32 = 0x02
    static let permissionsFlag: UInt32 = 0x04
    static let timesFlag: UInt32 = 0x08
    static let extendedFlag: UInt32 = 0x8000_0000

    public var size: UInt64?
    public var uid: UInt32?
    public var gid: UInt32?
    /// Mode bits including the file type (`S_IFMT`).
    public var permissions: UInt32?
    public var accessTime: UInt32?
    public var modificationTime: UInt32?

    public init(size: UInt64? = nil, uid: UInt32? = nil, gid: UInt32? = nil, permissions: UInt32? = nil,
                accessTime: UInt32? = nil, modificationTime: UInt32? = nil) {
        self.size = size
        self.uid = uid
        self.gid = gid
        self.permissions = permissions
        self.accessTime = accessTime
        self.modificationTime = modificationTime
    }

    var fileType: UInt32? { permissions.map { $0 & 0o170000 } }
    public var isDirectory: Bool { fileType == 0o040000 }
    public var isSymlink: Bool { fileType == 0o120000 }
    public var isRegularFile: Bool { fileType == 0o100000 }

    public var modificationDate: Date? {
        modificationTime.map { Date(timeIntervalSince1970: TimeInterval($0)) }
    }
}

/// One `SSH_FXP_NAME` entry.
public struct SFTPName: Equatable, Sendable {
    public var filename: String
    /// `ls -l` style line; informational only.
    public var longname: String
    public var attributes: SFTPAttributes
}

// MARK: - Encoding

struct SFTPWriter {
    private(set) var bytes: [UInt8] = []

    mutating func byte(_ value: UInt8) { bytes.append(value) }

    mutating func uint32(_ value: UInt32) {
        bytes.append(UInt8(truncatingIfNeeded: value >> 24))
        bytes.append(UInt8(truncatingIfNeeded: value >> 16))
        bytes.append(UInt8(truncatingIfNeeded: value >> 8))
        bytes.append(UInt8(truncatingIfNeeded: value))
    }

    mutating func uint64(_ value: UInt64) {
        uint32(UInt32(truncatingIfNeeded: value >> 32))
        uint32(UInt32(truncatingIfNeeded: value))
    }

    mutating func string(_ value: String) { data(Array(value.utf8)) }

    mutating func data<C: Collection>(_ value: C) where C.Element == UInt8 {
        uint32(UInt32(value.count))
        bytes.append(contentsOf: value)
    }

    mutating func attributes(_ attributes: SFTPAttributes) {
        var flags: UInt32 = 0
        if attributes.size != nil { flags |= SFTPAttributes.sizeFlag }
        if attributes.uid != nil && attributes.gid != nil { flags |= SFTPAttributes.uidGIDFlag }
        if attributes.permissions != nil { flags |= SFTPAttributes.permissionsFlag }
        if attributes.accessTime != nil && attributes.modificationTime != nil { flags |= SFTPAttributes.timesFlag }
        uint32(flags)
        if let size = attributes.size { uint64(size) }
        if let uid = attributes.uid, let gid = attributes.gid {
            uint32(uid)
            uint32(gid)
        }
        if let permissions = attributes.permissions { uint32(permissions) }
        if let atime = attributes.accessTime, let mtime = attributes.modificationTime {
            uint32(atime)
            uint32(mtime)
        }
    }

    /// A framed packet: length, type, then the body (which starts with the request id, except for INIT).
    static func packet(_ type: SFTPPacketType, _ body: (inout SFTPWriter) -> Void) -> Data {
        var payload = SFTPWriter()
        payload.byte(type.rawValue)
        body(&payload)
        var framed = SFTPWriter()
        framed.uint32(UInt32(payload.bytes.count))
        framed.bytes.append(contentsOf: payload.bytes)
        return Data(framed.bytes)
    }
}

// MARK: - Decoding

struct SFTPReader {
    private let bytes: [UInt8]
    private var offset = 0

    init(_ bytes: [UInt8]) { self.bytes = bytes }

    var isAtEnd: Bool { offset >= bytes.count }

    private mutating func take(_ count: Int) throws(SFTPError) -> ArraySlice<UInt8> {
        guard count >= 0, bytes.count - offset >= count else { throw .protocolViolation("数据包不完整") }
        defer { offset += count }
        return bytes[offset..<offset + count]
    }

    mutating func byte() throws(SFTPError) -> UInt8 { try take(1).first! }

    mutating func uint32() throws(SFTPError) -> UInt32 {
        try take(4).reduce(0) { $0 << 8 | UInt32($1) }
    }

    mutating func uint64() throws(SFTPError) -> UInt64 {
        try take(8).reduce(0) { $0 << 8 | UInt64($1) }
    }

    mutating func data() throws(SFTPError) -> Data {
        Data(try take(Int(try uint32())))
    }

    /// File names that are not UTF-8 are decoded with replacement characters.
    mutating func string() throws(SFTPError) -> String {
        String(decoding: try take(Int(try uint32())), as: UTF8.self)
    }

    mutating func attributes() throws(SFTPError) -> SFTPAttributes {
        let flags = try uint32()
        var attributes = SFTPAttributes()
        if flags & SFTPAttributes.sizeFlag != 0 { attributes.size = try uint64() }
        if flags & SFTPAttributes.uidGIDFlag != 0 {
            attributes.uid = try uint32()
            attributes.gid = try uint32()
        }
        if flags & SFTPAttributes.permissionsFlag != 0 { attributes.permissions = try uint32() }
        if flags & SFTPAttributes.timesFlag != 0 {
            attributes.accessTime = try uint32()
            attributes.modificationTime = try uint32()
        }
        if flags & SFTPAttributes.extendedFlag != 0 {
            let count = try uint32()
            for _ in 0..<count {
                _ = try data()
                _ = try data()
            }
        }
        return attributes
    }
}

/// A decoded reply to a request.
enum SFTPResponse: Sendable {
    case status(code: UInt32, message: String)
    case handle(Data)
    case data(Data)
    case name([SFTPName])
    case attrs(SFTPAttributes)
    case extendedReply(Data)

    /// Parses one packet body (after the length): type, id, payload.
    static func parse(_ body: [UInt8]) throws(SFTPError) -> (id: UInt32, response: SFTPResponse) {
        var reader = SFTPReader(body)
        let rawType = try reader.byte()
        guard let type = SFTPPacketType(rawValue: rawType) else {
            throw .protocolViolation("未知的数据包类型 \(rawType)")
        }
        let id = try reader.uint32()
        switch type {
        case .status:
            let code = try reader.uint32()
            // Some old servers omit the message and language tag.
            let message = try reader.isAtEnd ? "" : reader.string()
            return (id, .status(code: code, message: message))
        case .handle:
            return (id, .handle(try reader.data()))
        case .data:
            return (id, .data(try reader.data()))
        case .name:
            let count = try reader.uint32()
            var names: [SFTPName] = []
            names.reserveCapacity(Int(min(count, 4096)))
            for _ in 0..<count {
                let filename = try reader.string()
                let longname = try reader.string()
                names.append(SFTPName(filename: filename, longname: longname, attributes: try reader.attributes()))
            }
            return (id, .name(names))
        case .attrs:
            return (id, .attrs(try reader.attributes()))
        case .extendedReply:
            var rest: [UInt8] = []
            while !reader.isAtEnd { rest.append(try reader.byte()) }
            return (id, .extendedReply(Data(rest)))
        default:
            throw .protocolViolation("意外的数据包类型 \(rawType)")
        }
    }
}
