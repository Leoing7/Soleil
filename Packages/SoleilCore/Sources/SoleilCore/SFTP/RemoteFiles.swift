import Foundation

/// POSIX-style remote paths. Windows OpenSSH uses the same form (`/C:/Users/leo`).
public enum RemotePath {
    public static func join(_ directory: String, _ name: String) -> String {
        directory.hasSuffix("/") ? directory + name : directory + "/" + name
    }

    public static func parent(of path: String) -> String {
        var trimmed = path
        while trimmed.count > 1 && trimmed.hasSuffix("/") { trimmed.removeLast() }
        guard trimmed != "/", let slash = trimmed.lastIndex(of: "/") else { return trimmed.hasPrefix("/") ? "/" : "." }
        let parent = String(trimmed[..<slash])
        return parent.isEmpty ? "/" : parent
    }

    public static func lastComponent(_ path: String) -> String {
        var trimmed = path
        while trimmed.count > 1 && trimmed.hasSuffix("/") { trimmed.removeLast() }
        guard let slash = trimmed.lastIndex(of: "/"), trimmed != "/" else { return trimmed }
        return String(trimmed[trimmed.index(after: slash)...])
    }

    /// Breadcrumbs: `/home/leo` → `/`, `/home`, `/home/leo`.
    public static func breadcrumbs(_ path: String) -> [(name: String, path: String)] {
        guard path.hasPrefix("/") else { return [(path, path)] }
        var result: [(String, String)] = [("/", "/")]
        var current = ""
        for part in path.split(separator: "/") {
            current += "/" + part
            result.append((String(part), current))
        }
        return result
    }

    /// One path component that cannot climb out of its folder: not empty, `.`
    /// or `..`, no `/`, NUL or control characters. Names a server sends are
    /// checked before they are used for local files.
    public static func isSafeName(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".."
            && !name.unicodeScalars.contains { $0 == "/" || CharacterSet.controlCharacters.contains($0) }
    }

    /// `report.pdf` → `report (2).pdf`, `a.tar.gz` → `a (2).tar.gz`, `.zshrc` → `.zshrc (2)`.
    public static func numberedName(_ name: String, _ number: Int) -> String {
        let (base, ext) = splitExtension(name)
        return "\(base) (\(number))\(ext)"
    }

    static func splitExtension(_ name: String) -> (base: String, ext: String) {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return (name, "") }
        var base = String(name[..<dot])
        var ext = String(name[dot...])
        if base.lowercased().hasSuffix(".tar"), base.count > 4 {
            ext = String(base.suffix(4)) + ext
            base.removeLast(4)
        }
        return (base, ext)
    }
}

/// One entry of a remote folder.
public struct RemoteFile: Identifiable, Hashable, Sendable {
    public enum Kind: String, Sendable {
        case file, directory, symlink, other
    }

    public var name: String
    public var path: String
    public var kind: Kind
    /// For a symlink, what it points at (nil if it dangles or was not checked).
    public var targetKind: Kind?
    public var size: UInt64?
    public var modified: Date?
    public var permissions: UInt32?

    public var id: String { path }

    public init(name: String, path: String, kind: Kind, targetKind: Kind? = nil, size: UInt64? = nil,
                modified: Date? = nil, permissions: UInt32? = nil) {
        self.name = name
        self.path = path
        self.kind = kind
        self.targetKind = targetKind
        self.size = size
        self.modified = modified
        self.permissions = permissions
    }

    init(name: SFTPName, in directory: String) {
        self.init(name: name.filename, path: RemotePath.join(directory, name.filename),
                  kind: Self.kind(of: name.attributes, longname: name.longname),
                  size: name.attributes.size, modified: name.attributes.modificationDate,
                  permissions: name.attributes.permissions)
    }

    /// From the mode bits, or the first letter of the `ls -l` line if the server sent no mode.
    static func kind(of attributes: SFTPAttributes, longname: String = "") -> Kind {
        if attributes.permissions != nil {
            if attributes.isDirectory { return .directory }
            if attributes.isSymlink { return .symlink }
            if attributes.isRegularFile { return .file }
            return .other
        }
        switch longname.first {
        case "d": return .directory
        case "l": return .symlink
        case "-": return .file
        default: return .file
        }
    }

    /// A folder, or a symlink to one: opening it navigates.
    public var isDirectoryLike: Bool { kind == .directory || (kind == .symlink && targetKind == .directory) }

    public var isHidden: Bool { name.hasPrefix(".") }

    /// `drwxr-xr-x`, or empty when unknown.
    public var permissionsText: String {
        guard let permissions else { return "" }
        let letters = Array("rwxrwxrwx")
        var text: String
        switch kind {
        case .directory: text = "d"
        case .symlink: text = "l"
        case .file: text = "-"
        case .other: text = "?"
        }
        for bit in 0..<9 {
            text.append(permissions & (1 << (8 - bit)) != 0 ? letters[bit] : "-")
        }
        return text
    }
}

/// Progress of one transfer, written by the transfer and read by the UI.
public final class TransferMeter: @unchecked Sendable {
    private let lock = NSLock()
    private var bytesDone: UInt64 = 0
    private var bytesResumed: UInt64 = 0
    private var filesDone = 0
    private var current = ""
    /// Limits how fast this transfer sends requests; nil means as fast as possible.
    public let throttle: TransferThrottle?

    public init(throttle: TransferThrottle? = nil) {
        self.throttle = throttle
    }

    public var bytes: UInt64 { lock.withLock { bytesDone } }
    /// Part of `bytes` an earlier attempt already copied (E); not counted for speed.
    public var resumedBytes: UInt64 { lock.withLock { bytesResumed } }
    public var files: Int { lock.withLock { filesDone } }
    /// Name of the file being copied.
    public var currentFile: String { lock.withLock { current } }

    func add(_ count: Int) { lock.withLock { bytesDone += UInt64(count) } }
    func skip(_ count: UInt64) {
        lock.withLock {
            bytesDone += count
            bytesResumed += count
        }
    }
    func finishFile() { lock.withLock { filesDone += 1 } }
    func begin(_ name: String) { lock.withLock { current = name } }
}

/// Everything one upload or download copies, walked before copying so the UI knows the total.
public struct TransferPlan: Sendable {
    public struct Item: Sendable, Equatable {
        public enum Kind: Sendable { case directory, file }
        public var kind: Kind
        /// Relative to the top item, `/`-separated; empty for the top item itself.
        public var relativePath: String
        /// Remote path (download) or local path (upload).
        public var source: String
        public var size: UInt64
        public var modified: Date?
    }

    public var items: [Item] = []
    /// Symlinks, devices and badly named entries inside folders that are not copied.
    public var skipped = 0

    public var totalBytes: UInt64 { items.reduce(0) { $0 + $1.size } }
    public var fileCount: Int { items.filter { $0.kind == .file }.count }
    public var isDirectory: Bool { items.first?.kind == .directory }

    mutating func add(_ kind: Item.Kind, _ relativePath: String, source: String, size: UInt64 = 0,
                      modified: Date? = nil) {
        items.append(Item(kind: kind, relativePath: relativePath, source: source, size: size, modified: modified))
    }

    static func child(_ relative: String, _ name: String) -> String {
        relative.isEmpty ? name : relative + "/" + name
    }

    /// Local files under `url`: a regular file, or a folder walked without
    /// following symlinks (`.DS_Store` is left out).
    public static func upload(_ url: URL) throws -> TransferPlan {
        let root = url.resolvingSymlinksInPath()
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey,
                                         .contentModificationDateKey]
        let values = try root.resourceValues(forKeys: keys)
        var plan = TransferPlan()
        if values.isRegularFile == true {
            plan.add(.file, "", source: root.path, size: UInt64(values.fileSize ?? 0),
                     modified: values.contentModificationDate)
            return plan
        }
        guard values.isDirectory == true else {
            throw TransferError.unsupportedItem(root.lastPathComponent)
        }
        plan.add(.directory, "", source: root.path)
        let rootDepth = root.standardizedFileURL.pathComponents.count
        guard let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: Array(keys))
        else { return plan }
        for case let child as URL in enumerator {
            let relative = child.standardizedFileURL.pathComponents.dropFirst(rootDepth).joined(separator: "/")
            guard !relative.isEmpty else { continue }
            let name = child.lastPathComponent
            if name == ".DS_Store" { continue }
            let childValues = try child.resourceValues(forKeys: keys)
            if childValues.isSymbolicLink == true || !RemotePath.isSafeName(name) {
                plan.skipped += 1
            } else if childValues.isDirectory == true {
                plan.add(.directory, relative, source: child.path)
            } else if childValues.isRegularFile == true {
                plan.add(.file, relative, source: child.path, size: UInt64(childValues.fileSize ?? 0),
                         modified: childValues.contentModificationDate)
            } else {
                plan.skipped += 1
            }
        }
        return plan
    }

    /// A local name that is free in `directory`: `name`, `name (2)`, …
    public static func freeLocalURL(in directory: URL, name: String,
                                    exists: (URL) -> Bool = { FileManager.default.fileExists(atPath: $0.path) }) -> URL {
        var candidate = directory.appendingPathComponent(name)
        var number = 2
        while exists(candidate) {
            candidate = directory.appendingPathComponent(RemotePath.numberedName(name, number))
            number += 1
        }
        return candidate
    }
}
