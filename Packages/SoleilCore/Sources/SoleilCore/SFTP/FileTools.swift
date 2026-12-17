import CryptoKit
import Darwin
import Foundation

// File browser extras (sync, .gitignore, checksums, packed transfers, archives, CSV).

// MARK: - .gitignore

/// The patterns of one `.gitignore` (gitignore(5)): `#` comments, `!` negation, a trailing `/` for
/// folders only, a `/` before the end anchors to the root, `*`, `?`, `[…]` and `**`. The last
/// matching pattern wins. `.git` is always ignored.
public struct GitIgnore: Sendable {
    struct Rule: Sendable {
        let regex: NSRegularExpression
        let negated: Bool
        let directoryOnly: Bool
    }

    private let rules: [Rule]

    public init(_ text: String) {
        var rules: [Rule] = []
        for raw in text.split(whereSeparator: \.isNewline) {
            var line = String(raw)
            while line.hasSuffix(" ") && !line.hasSuffix("\\ ") { line.removeLast() }
            guard !line.isEmpty, !line.hasPrefix("#") else { continue }
            var negated = false
            if line.hasPrefix("!") {
                negated = true
                line.removeFirst()
            } else if line.hasPrefix("\\!") || line.hasPrefix("\\#") {
                line.removeFirst()
            }
            var directoryOnly = false
            if line.hasSuffix("/") {
                directoryOnly = true
                line.removeLast()
            }
            guard !line.isEmpty else { continue }
            // A slash anywhere but the end anchors the pattern to the root.
            let anchored = line.contains("/")
            if line.hasPrefix("/") { line.removeFirst() }
            let body = Self.regexBody(line)
            let pattern = anchored ? "^\(body)$" : "^(?:.*/)?\(body)$"
            guard let regex = try? NSRegularExpression(pattern: pattern) else { continue }
            rules.append(Rule(regex: regex, negated: negated, directoryOnly: directoryOnly))
        }
        self.rules = rules
    }

    public static let empty = GitIgnore("")

    /// Whether `path` (relative, `/`-separated, no leading `/`) is ignored. A folder's contents are
    /// ignored with it: callers skip walking into an ignored folder.
    public func ignores(_ path: String, isDirectory: Bool) -> Bool {
        let name = path.split(separator: "/").last.map(String.init) ?? path
        if name == ".git" { return true }
        var ignored = false
        let range = NSRange(path.startIndex..., in: path)
        for rule in rules where !rule.directoryOnly || isDirectory {
            if rule.regex.firstMatch(in: path, range: range) != nil { ignored = !rule.negated }
        }
        return ignored
    }

    static func regexBody(_ glob: String) -> String {
        var out = ""
        let chars = Array(glob)
        var i = 0
        while i < chars.count {
            let c = chars[i]
            switch c {
            case "*":
                if i + 1 < chars.count, chars[i + 1] == "*" {
                    let atStart = i == 0 || chars[i - 1] == "/"
                    let atEnd = i + 2 == chars.count
                    if atStart, i + 2 < chars.count, chars[i + 2] == "/" {
                        out += "(?:.*/)?"   // `**/` : any number of folders
                        i += 3
                        continue
                    }
                    if atStart && atEnd || (i > 0 && chars[i - 1] == "/" && atEnd) {
                        out += ".*"          // `/**` : everything inside
                        i += 2
                        continue
                    }
                    out += "[^/]*"
                    i += 2
                    continue
                }
                out += "[^/]*"
            case "?":
                out += "[^/]"
            case "[":
                if let close = chars[(i + 1)...].firstIndex(of: "]") {
                    var set = String(chars[(i + 1)..<close])
                    if set.hasPrefix("!") { set = "^" + set.dropFirst() }
                    out += "[" + set.replacingOccurrences(of: "\\", with: "\\\\") + "]"
                    i = close + 1
                    continue
                }
                out += "\\["
            case "\\":
                if i + 1 < chars.count {
                    out += NSRegularExpression.escapedPattern(for: String(chars[i + 1]))
                    i += 2
                    continue
                }
            default:
                out += NSRegularExpression.escapedPattern(for: String(c))
            }
            i += 1
        }
        return out
    }
}

// MARK: - Folder sync

/// One side of a sync: relative path → size and modification time (whole seconds).
public struct SyncTree: Sendable, Equatable {
    public struct Entry: Sendable, Equatable {
        public var isDirectory: Bool
        public var size: UInt64
        public var modified: Int64
        public init(isDirectory: Bool, size: UInt64 = 0, modified: Int64 = 0) {
            self.isDirectory = isDirectory
            self.size = size
            self.modified = modified
        }
    }

    public var entries: [String: Entry] = [:]
    /// Items left out by `.gitignore`, symlinks and unsafe names.
    public var ignored = 0
    public init() {}

    /// Walks a local folder (no symlinks), leaving out what `ignore` matches.
    public static func local(_ root: URL, ignore: GitIgnore, limit: Int = 100_000) throws -> SyncTree {
        var tree = SyncTree()
        func walk(_ folder: URL, _ relative: String) throws {
            let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
            for name in names.sorted() {
                guard tree.entries.count < limit else { throw FolderSync.SyncError.tooMany(limit) }
                let url = folder.appendingPathComponent(name)
                let child = relative.isEmpty ? name : relative + "/" + name
                var info = stat()
                guard lstat(url.path, &info) == 0 else { continue }
                let type = info.st_mode & S_IFMT
                guard type == S_IFDIR || type == S_IFREG, RemotePath.isSafeName(name) else {
                    tree.ignored += 1
                    continue
                }
                let isDirectory = type == S_IFDIR
                if ignore.ignores(child, isDirectory: isDirectory) {
                    tree.ignored += 1
                    continue
                }
                tree.entries[child] = Entry(isDirectory: isDirectory, size: isDirectory ? 0 : UInt64(info.st_size),
                                            modified: Int64(info.st_mtimespec.tv_sec))
                if isDirectory { try walk(url, child) }
            }
        }
        try walk(root, "")
        return tree
    }
}

extension SFTPClient {
    /// Walks a remote folder (no symlinks), leaving out what `ignore` matches.
    public func syncTree(_ root: String, ignore: GitIgnore, limit: Int = 100_000) async throws -> SyncTree {
        var tree = SyncTree()
        func walk(_ folder: String, _ relative: String) async throws {
            for name in try await listDirectory(folder).sorted(by: { $0.filename < $1.filename }) {
                try Task.checkCancellation()
                guard tree.entries.count < limit else { throw FolderSync.SyncError.tooMany(limit) }
                let child = relative.isEmpty ? name.filename : relative + "/" + name.filename
                let kind = RemoteFile.kind(of: name.attributes, longname: name.longname)
                guard kind == .directory || kind == .file, RemotePath.isSafeName(name.filename) else {
                    tree.ignored += 1
                    continue
                }
                let isDirectory = kind == .directory
                if ignore.ignores(child, isDirectory: isDirectory) {
                    tree.ignored += 1
                    continue
                }
                tree.entries[child] = SyncTree.Entry(isDirectory: isDirectory, size: name.attributes.size ?? 0,
                                                     modified: Int64(name.attributes.modificationTime ?? 0))
                if isDirectory { try await walk(RemotePath.join(folder, name.filename), child) }
            }
        }
        try await walk(root, "")
        return tree
    }
}

/// What a sync would do: copy new and changed files from the source to the target, optionally
/// delete what only the target has. A file is unchanged when size and modification time (whole
/// seconds) agree, like rsync's quick check; copies carry the source's time over.
public struct FolderSync: Sendable, Equatable {
    public enum Direction: String, Sendable, Codable {
        /// This Mac → the server.
        case upload
        /// The server → this Mac.
        case download
    }

    public enum Action: String, Sendable {
        case create, update, delete
    }

    public struct Item: Sendable, Equatable, Identifiable {
        public var id: String { path }
        public let path: String
        public let action: Action
        public let isDirectory: Bool
        public let size: UInt64
    }

    public enum SyncError: Error, LocalizedError, Equatable {
        case tooMany(Int)
        case unsafeTarget
        public var errorDescription: String? {
            switch self {
            case .tooMany(let limit): "文件超过 \(limit) 个，请选一个小一些的文件夹。"
            case .unsafeTarget: "目标文件夹不能是根目录或个人文件夹本身之外的系统位置。"
            }
        }
    }

    public let direction: Direction
    public let items: [Item]
    public let unchanged: Int
    public let ignored: Int

    public init(direction: Direction, source: SyncTree, target: SyncTree, deleteExtra: Bool) {
        self.direction = direction
        var items: [Item] = []
        var unchanged = 0
        for (path, entry) in source.entries.sorted(by: { $0.key < $1.key }) {
            if let existing = target.entries[path] {
                if entry.isDirectory && existing.isDirectory { continue }
                if !entry.isDirectory && !existing.isDirectory {
                    if entry.size == existing.size && entry.modified == existing.modified {
                        unchanged += 1
                    } else {
                        items.append(Item(path: path, action: .update, isDirectory: false, size: entry.size))
                    }
                    continue
                }
                // A file where a folder is (or the other way): replace it.
                items.append(Item(path: path, action: .delete, isDirectory: existing.isDirectory, size: 0))
            }
            items.append(Item(path: path, action: .create, isDirectory: entry.isDirectory, size: entry.size))
        }
        if deleteExtra {
            // Only the topmost item of a missing folder: deleting it takes the rest.
            let extra = target.entries.keys.filter { source.entries[$0] == nil }.sorted()
            var deleted: [String] = []
            for path in extra where !deleted.contains(where: { path.hasPrefix($0 + "/") }) {
                deleted.append(path)
                items.append(Item(path: path, action: .delete, isDirectory: target.entries[path]!.isDirectory, size: 0))
            }
        }
        // Deletions first, then folders before their files (sorted paths).
        self.items = items.filter { $0.action == .delete } + items.filter { $0.action != .delete }
        self.unchanged = unchanged
        self.ignored = source.ignored
    }

    public var totalBytes: UInt64 { items.filter { $0.action != .delete }.reduce(0) { $0 + $1.size } }
    public func count(_ action: Action) -> Int { items.filter { $0.action == action }.count }

    /// Runs the plan between `local` and `remote` folders. Files go to a part file first and are
    /// renamed over the target, so an interrupted sync never leaves a half-written file under the
    /// real name.
    public func run(client: SFTPClient, local: URL, remote: String, meter: TransferMeter,
                    progress: @escaping @Sendable (Int) -> Void = { _ in }) async throws {
        let fileManager = FileManager.default
        let canReplace = client.extensions.contains(SFTPClient.posixRenameExtension)
        for (index, item) in items.enumerated() {
            try Task.checkCancellation()
            let localURL = local.appendingPathComponent(item.path)
            let remotePath = RemotePath.join(remote, item.path)
            switch (direction, item.action) {
            case (.upload, .delete):
                try await client.removeTree(remotePath)
            case (.download, .delete):
                try fileManager.removeItem(at: localURL)
            case (.upload, _) where item.isDirectory:
                if !(try await client.exists(remotePath)) { try await client.makeDirectory(remotePath) }
            case (.download, _) where item.isDirectory:
                try fileManager.createDirectory(at: localURL, withIntermediateDirectories: true)
            case (.upload, _):
                let modified = (try? fileManager.attributesOfItem(atPath: localURL.path)[.modificationDate]) as? Date
                let part = RemotePath.join(RemotePath.parent(of: remotePath),
                                           TransferResume.partName(RemotePath.lastComponent(remotePath),
                                                                   token: SFTPClient.partToken()))
                do {
                    try await client.uploadFile(localURL, size: item.size, modified: modified ?? Date(), to: part,
                                                meter: meter, resume: nil, key: "", reuse: false)
                    if item.action == .update {
                        if canReplace {
                            try await client.posixRename(part, to: remotePath)
                        } else {
                            try await client.removeFile(remotePath)
                            try await client.rename(part, to: remotePath)
                        }
                    } else {
                        try await client.rename(part, to: remotePath)
                    }
                } catch {
                    await client.uncancelled { try? await client.removeFile(part) }
                    throw error
                }
            case (.download, _):
                let folder = localURL.deletingLastPathComponent()
                let part = folder.appendingPathComponent(TransferResume.partName(localURL.lastPathComponent,
                                                                                 token: SFTPClient.partToken()))
                do {
                    let attributes = try await client.stat(remotePath)
                    try await client.downloadFile(remotePath, size: attributes.size ?? item.size, to: part,
                                                  meter: meter, resume: nil, key: "", reuse: false)
                    if let time = attributes.modificationDate {
                        try? fileManager.setAttributes([.modificationDate: time], ofItemAtPath: part.path)
                    }
                    // rename(2) replaces the old file atomically.
                    guard Darwin.rename(part.path, localURL.path) == 0 else {
                        throw TransferError.localWriteFailed(String(cString: strerror(errno)))
                    }
                } catch {
                    try? fileManager.removeItem(at: part)
                    throw error
                }
            }
            progress(index + 1)
        }
    }
}

// MARK: - Checksums

/// SHA-256 of local files: relative path ("./name", "./folder/file") → lowercase hex.
public enum FileChecksums {
    public static func local(_ url: URL) throws -> [String: String] {
        var result: [String: String] = [:]
        var info = stat()
        guard lstat(url.path, &info) == 0 else { throw TransferError.localWriteFailed(String(cString: strerror(errno))) }
        if info.st_mode & S_IFMT == S_IFDIR {
            let base = url.standardizedFileURL.path
            let enumerator = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey,
                                                                                                    .isSymbolicLinkKey])
            while let item = enumerator?.nextObject() as? URL {
                let values = try? item.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                guard values?.isSymbolicLink != true, values?.isRegularFile == true else { continue }
                let path = item.standardizedFileURL.path
                guard path.hasPrefix(base + "/") else { continue }
                result["./" + path.dropFirst(base.count + 1)] = hex(try sha256OfFile(item))
            }
        } else {
            result["./" + url.lastPathComponent] = hex(try sha256OfFile(url))
        }
        return result
    }

    public static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    /// Compares two maps: nil when they agree, else the first differing paths (at most 5).
    public static func differences(_ local: [String: String], _ remote: [String: String]) -> [String]? {
        let keys = Set(local.keys).union(remote.keys).sorted()
        let differing = keys.filter { local[$0] != remote[$0] }
        return differing.isEmpty ? nil : Array(differing.prefix(5))
    }
}

/// Scripts the file browser runs over the host's SSH login (stdin carries the paths, one per line).
public enum RemoteFileScripts {
    public static let checksumMarker = "SOLEIL-SUM"

    /// SHA-256 of a file or of every file under a folder (symlinks skipped).
    /// Output: `SOLEIL-SUM <hex> ./relative/path`.
    public static let checksumPosix = RemoteScript.posix(#"""
    IFS= read -r p || exit 2
    if command -v sha256sum >/dev/null 2>&1; then s="sha256sum"; elif command -v shasum >/dev/null 2>&1; then s="shasum -a 256"; elif command -v openssl >/dev/null 2>&1; then s="openssl dgst -sha256 -r"; else exit 4; fi
    if [ -d "$p" ]; then cd -- "$p" || exit 3; find . -type f -exec $s {} + ; else cd -- "$(dirname -- "$p")" || exit 3; $s "./$(basename -- "$p")"; fi | while read -r h f; do echo "SOLEIL-SUM $h ${f#[*]}"; done
    """#)

    public static let checksumWindows = RemoteScript.powershell(RemoteScript.powershellPreamble + #"""
    $p = [Console]::In.ReadLine()
    if ($p -match '^/[A-Za-z]:') { $p = $p.Substring(1) }
    $i = Get-Item -LiteralPath $p -Force
    if ($i.PSIsContainer) {
      Get-ChildItem -LiteralPath $p -Recurse -File -Force | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | ForEach-Object {
        $r = $_.FullName.Substring($i.FullName.TrimEnd('\').Length).Replace('\', '/')
        'SOLEIL-SUM ' + (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLower() + ' .' + $r
      }
    } else {
      'SOLEIL-SUM ' + (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLower() + ' ./' + $i.Name
    }
    """#)

    /// Parses checksum output; nil when there is no line at all.
    public static func parseChecksums(_ text: String) -> [String: String]? {
        var result: [String: String] = [:]
        for line in text.split(whereSeparator: \.isNewline) {
            let parts = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: false)
            guard parts.count == 3, parts[0] == checksumMarker, parts[1].count == 64 else { continue }
            var path = String(parts[2])
            if path.hasPrefix("*") { path.removeFirst() }
            result[path] = parts[1].lowercased()
        }
        return result.isEmpty ? nil : result
    }

    /// Extracts an archive (stdin: archive, new folder) into a new folder. Exit 3: the folder could
    /// not be made, 4: no tool for this kind of archive, 5: not an archive.
    public static let extract = RemoteScript.posix(#"""
    IFS= read -r a || exit 2
    IFS= read -r d || exit 2
    case "$a" in
    *.tar.gz|*.tgz|*.tar.bz2|*.tbz|*.tbz2|*.tar.xz|*.txz|*.tar.zst|*.tar|*.zip|*.7z|*.rar) ;;
    *) exit 5 ;;
    esac
    mkdir -- "$d" || exit 3
    cd -- "$d" || exit 3
    case "$a" in
    *.tar.gz|*.tgz) tar -xzf "$a" ;;
    *.tar.bz2|*.tbz|*.tbz2) tar -xjf "$a" ;;
    *.tar.xz|*.txz) tar -xJf "$a" ;;
    *.tar.zst) tar --zstd -xf "$a" ;;
    *.tar) tar -xf "$a" ;;
    *.zip) if command -v unzip >/dev/null 2>&1; then unzip -q "$a"; elif command -v bsdtar >/dev/null 2>&1; then bsdtar -xf "$a"; elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$a" .; else cd /; rmdir -- "$d"; exit 4; fi ;;
    *.7z) if command -v 7z >/dev/null 2>&1; then 7z x -bd -y "$a" >/dev/null; elif command -v 7za >/dev/null 2>&1; then 7za x -bd -y "$a" >/dev/null; else cd /; rmdir -- "$d"; exit 4; fi ;;
    *.rar) if command -v unrar >/dev/null 2>&1; then unrar x -idq "$a"; elif command -v bsdtar >/dev/null 2>&1; then bsdtar -xf "$a"; else cd /; rmdir -- "$d"; exit 4; fi ;;
    esac
    """#)

    public static let extractWindows = RemoteScript.powershell(RemoteScript.powershellPreamble + #"""
    $a = [Console]::In.ReadLine(); $d = [Console]::In.ReadLine()
    if ($a -match '^/[A-Za-z]:') { $a = $a.Substring(1) }
    if ($d -match '^/[A-Za-z]:') { $d = $d.Substring(1) }
    $ErrorActionPreference = 'Stop'
    try {
      New-Item -ItemType Directory -Path $d | Out-Null
      if ($a -match '\.zip$') { Expand-Archive -LiteralPath $a -DestinationPath $d }
      elseif ($a -match '\.(tar|tgz|tar\.gz|tar\.bz2|tar\.xz)$') { tar.exe -xf $a -C $d; if ($LASTEXITCODE -ne 0) { exit 4 } }
      else { Remove-Item -LiteralPath $d; exit 5 }
    } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 3 }
    """#)

    /// Whether `name` looks like an archive `extract` handles.
    public static func isArchive(_ name: String) -> Bool {
        let lower = name.lowercased()
        return [".tar.gz", ".tgz", ".tar.bz2", ".tbz", ".tbz2", ".tar.xz", ".txz", ".tar.zst", ".tar", ".zip",
                ".7z", ".rar"].contains { lower.hasSuffix($0) }
    }

    /// The folder an archive extracts into: `logs.tar.gz` → `logs`.
    public static func extractedName(_ name: String) -> String {
        let lower = name.lowercased()
        for suffix in [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tgz", ".tbz2", ".tbz", ".txz", ".tar", ".zip",
                       ".7z", ".rar"] where lower.hasSuffix(suffix) && name.count > suffix.count {
            return String(name.dropLast(suffix.count))
        }
        return name + " 内容"
    }

    /// Packed download: archives a file or folder (stdin: path) to a new temporary `.tar.gz` and
    /// prints `SOLEIL-PACK <path>`. The caller downloads and removes it.
    public static let pack = RemoteScript.posix(#"""
    IFS= read -r p || exit 2
    [ -e "$p" ] || exit 3
    t=$(mktemp "${TMPDIR:-/tmp}/soleil-pack.XXXXXXXX") || exit 4
    if tar -czf "$t" -C "$(dirname -- "$p")" -- "$(basename -- "$p")" 2>/dev/null || [ -s "$t" ]; then echo "SOLEIL-PACK $t"; else rm -f -- "$t"; exit 5; fi
    """#)

    /// Packed upload: unpacks an uploaded archive (stdin: archive, staging folder, top name, final
    /// path) and moves its single top item into place. Removes the archive and the staging folder.
    public static let unpack = RemoteScript.posix(#"""
    IFS= read -r a || exit 2
    IFS= read -r s || exit 2
    IFS= read -r n || exit 2
    IFS= read -r f || exit 2
    r=0
    if mkdir -- "$s"; then
      if tar -xzf "$a" -C "$s"; then mv -- "$s/$n" "$f" || r=6; else r=5; fi
      rm -rf -- "$s"
    else r=3; fi
    rm -f -- "$a"
    exit $r
    """#)

    public static func packedPath(_ text: String) -> String? {
        text.split(whereSeparator: \.isNewline).lazy.compactMap { line -> String? in
            line.hasPrefix("SOLEIL-PACK ") ? String(line.dropFirst("SOLEIL-PACK ".count)) : nil
        }.first
    }
}

// MARK: - Local archives

/// `/usr/bin/tar` on this Mac for packed transfers.
public enum LocalArchive {
    public enum Failure: Error, LocalizedError {
        case tar(String)
        public var errorDescription: String? {
            switch self { case .tar(let message): "打包失败：\(message)" }
        }
    }

    /// `item` as a new `.tar.gz` in `folder` (no AppleDouble `._` files).
    public static func pack(_ item: URL, into folder: URL) async throws -> URL {
        let archive = folder.appendingPathComponent("soleil-pack-\(UUID().uuidString).tar.gz")
        try await tar(["-czf", archive.path, "-C", item.deletingLastPathComponent().path, "--",
                       item.lastPathComponent])
        return archive
    }

    public static func unpack(_ archive: URL, into folder: URL) async throws {
        try await tar(["-xzf", archive.path, "-C", folder.path])
    }

    private static func tar(_ arguments: [String]) async throws {
        try await Task.detached {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
            process.arguments = arguments
            var environment = ProcessInfo.processInfo.environment
            environment["COPYFILE_DISABLE"] = "1"
            process.environment = environment
            let errors = Pipe()
            process.standardError = errors
            process.standardOutput = FileHandle.nullDevice
            try process.run()
            let message = errors.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else {
                throw Failure.tar(String(decoding: message, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }.value
    }
}

// MARK: - CSV

public enum CSVTable {
    /// RFC 4180 rows (quoted fields, doubled quotes, newlines inside quotes); `,`, `;` or tab,
    /// whichever the first line has most of. At most `limit` rows.
    public static func parse(_ text: String, limit: Int = 2000) -> [[String]] {
        let firstLine = text.prefix { $0 != "\n" }
        let separator: Character = [",", ";", "\t"].max { a, b in
            firstLine.filter { $0 == a }.count < firstLine.filter { $0 == b }.count
        } ?? ","
        var rows: [[String]] = []
        var row: [String] = []
        var field = ""
        var quoted = false
        var iterator = text.makeIterator()
        var pending: Character?
        while let c = pending ?? iterator.next() {
            pending = nil
            if quoted {
                if c == "\"" {
                    if let next = iterator.next() {
                        if next == "\"" { field.append("\"") } else {
                            quoted = false
                            pending = next
                        }
                    } else {
                        quoted = false
                    }
                } else {
                    field.append(c)
                }
                continue
            }
            switch c {
            case "\"" where field.isEmpty:
                quoted = true
            case separator:
                row.append(field)
                field = ""
            case "\n", "\r\n", "\r":
                row.append(field)
                field = ""
                rows.append(row)
                row = []
                if rows.count >= limit { return rows }
            default:
                field.append(c)
            }
        }
        if !field.isEmpty || !row.isEmpty {
            row.append(field)
            rows.append(row)
        }
        return rows
    }
}
