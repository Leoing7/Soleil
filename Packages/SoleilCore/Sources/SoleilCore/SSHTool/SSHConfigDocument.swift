import Darwin
import Foundation

/// The fields Soleil edits in one `Host <alias>` block of `~/.ssh/config`.
public struct SSHConfigEntry: Codable, Hashable, Sendable {
    public var alias: String
    public var hostName: String
    public var user: String
    public var port: Int?
    public var identityFile: String
    /// `ProxyJump`, e.g. `bastion` or `me@a:2222,b` (several hops, in order).
    public var proxyJump: String

    public init(alias: String, hostName: String = "", user: String = "", port: Int? = nil,
                identityFile: String = "", proxyJump: String = "") {
        self.alias = alias
        self.hostName = hostName
        self.user = user
        self.port = port
        self.identityFile = identityFile
        self.proxyJump = proxyJump
    }

    /// The address ssh dials: HostName, else the alias.
    public var address: String {
        let name = hostName.trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? alias : name
    }

    /// `user@host:port`, with the parts that are set.
    public var summary: String {
        var text = address
        if !user.isEmpty { text = "\(user)@\(text)" }
        if let port, port != 22 { text += ":\(port)" }
        return text
    }

    /// The jump hosts, first hop first.
    public var jumpHops: [String] {
        proxyJump.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    /// What is wrong with the entry, in words for the editor; empty when it can be written.
    public func validationIssues() -> [String] {
        var issues: [String] = []
        if alias.trimmingCharacters(in: .whitespaces).isEmpty {
            issues.append("名称不能为空")
        } else if !Self.isLiteralAlias(alias) {
            issues.append("名称只能是一个词，不能有空格、* ? ! 或以 - 开头")
        }
        if !hostName.isEmpty && !Self.isWord(hostName) { issues.append("地址不能有空格或以 - 开头") }
        if !user.isEmpty && !Self.isWord(user) { issues.append("用户名不能有空格或以 - 开头") }
        if let port, !(1...65535).contains(port) { issues.append("端口应在 1–65535 之间") }
        if !identityFile.isEmpty && (identityFile.contains("\"") || identityFile.hasPrefix("-")
                                     || identityFile.unicodeScalars.contains { CharacterSet.newlines.contains($0) }) {
            issues.append("私钥路径不能有引号或换行")
        }
        if !proxyJump.isEmpty && !Self.isValidJump(proxyJump) { issues.append("跳板机格式应为 用户@主机:端口，多级用逗号分开") }
        return issues
    }

    public static func isLiteralAlias(_ value: String) -> Bool {
        isWord(value) && !value.contains(where: { "*?!,".contains($0) })
    }

    static func isWord(_ value: String) -> Bool {
        !value.isEmpty && !value.hasPrefix("-") && !value.contains("\"") && !value.contains("'")
            && value.unicodeScalars.allSatisfy { !CharacterSet.whitespacesAndNewlines.contains($0)
                && !CharacterSet.controlCharacters.contains($0) }
    }

    static func isValidJump(_ jump: String) -> Bool {
        guard isWord(jump.replacingOccurrences(of: ", ", with: ",")) else { return false }
        return jump.split(separator: ",", omittingEmptySubsequences: false).allSatisfy { raw in
            let hop = raw.trimmingCharacters(in: .whitespaces)
            let endpoint = hop.hasPrefix("ssh://") ? hop.dropFirst(6) : Substring(hop)
            return !endpoint.isEmpty && endpoint.first != "-" && endpoint.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
                    || "_.-:@[]%".utf8.contains($0)
            }
        }
    }
}

/// `~/.ssh/config` as text, edited line by line so comments, order and formatting stay.
/// Only `Host` blocks with exactly one literal alias are editable; everything else is kept as is.
public struct SSHConfigDocument: Equatable, Sendable {
    public private(set) var lines: [String]
    /// Whether the original text ended with a newline.
    private var trailingNewline: Bool

    public init(text: String) {
        var parts = text.components(separatedBy: "\n")
        trailingNewline = text.hasSuffix("\n") || text.isEmpty
        if trailingNewline, parts.last == "" { parts.removeLast() }
        lines = parts.map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
    }

    public var text: String {
        lines.joined(separator: "\n") + (lines.isEmpty ? "" : "\n")
    }

    // MARK: Reading

    struct Token {
        var keyword: String
        var arguments: [String]
    }

    /// The keyword (lowercased) and its arguments, or nil for blank and comment lines.
    static func parse(_ line: String) -> Token? {
        let trimmed = line.drop(while: \.isWhitespace)
        let keyword = trimmed.prefix { !$0.isWhitespace && $0 != "=" }
        guard !keyword.isEmpty, !keyword.hasPrefix("#") else { return nil }
        var rest = trimmed.dropFirst(keyword.count).drop(while: \.isWhitespace)
        if rest.first == "=" { rest = rest.dropFirst().drop(while: \.isWhitespace) }
        var arguments: [String] = []
        var word = ""
        var quote: Character?
        var started = false
        for character in rest {
            if let open = quote {
                if character == open { quote = nil } else { word.append(character) }
                started = true
            } else if character == "#" && !started {
                break
            } else if character.isWhitespace {
                if started { arguments.append(word) }
                word = ""
                started = false
            } else if character == "\"" || character == "'" {
                quote = character
                started = true
            } else {
                word.append(character)
                started = true
            }
        }
        if started { arguments.append(word) }
        return Token(keyword: keyword.lowercased(), arguments: arguments)
    }

    /// A `Host` or `Match` line and the lines up to the next one.
    struct Block {
        var start: Int
        /// Exclusive.
        var end: Int
        var isMatch: Bool
        var patterns: [String]

        var literalAlias: String? {
            guard !isMatch, patterns.count == 1, SSHConfigEntry.isLiteralAlias(patterns[0]) else { return nil }
            return patterns[0]
        }

        var hasWildcard: Bool { isMatch || patterns.contains { $0.contains("*") || $0.contains("?") || $0.hasPrefix("!") } }
    }

    func blocks() -> [Block] {
        var result: [Block] = []
        for (index, line) in lines.enumerated() {
            guard let token = Self.parse(line), token.keyword == "host" || token.keyword == "match" else { continue }
            if !result.isEmpty { result[result.count - 1].end = index }
            result.append(Block(start: index, end: lines.count, isMatch: token.keyword == "match",
                                patterns: token.arguments))
        }
        return result
    }

    /// Aliases of the blocks Soleil can edit, in file order.
    public var editableAliases: [String] {
        var seen: Set<String> = []
        return blocks().compactMap(\.literalAlias).filter { seen.insert($0).inserted }
    }

    /// Every literal alias named on a `Host` line (also in multi-pattern blocks).
    public var allAliases: Set<String> {
        Set(blocks().filter { !$0.isMatch }.flatMap(\.patterns).filter(SSHConfigEntry.isLiteralAlias))
    }

    private func block(for alias: String) -> Block? {
        blocks().first { $0.literalAlias == alias }
    }

    /// The values written in the alias's own block (first of each), not merged with other blocks.
    public func entry(for alias: String) -> SSHConfigEntry? {
        guard let block = block(for: alias) else { return nil }
        var entry = SSHConfigEntry(alias: alias)
        for index in (block.start + 1)..<block.end {
            guard let token = Self.parse(lines[index]), let value = token.arguments.first else { continue }
            switch token.keyword {
            case "hostname" where entry.hostName.isEmpty: entry.hostName = value
            case "user" where entry.user.isEmpty: entry.user = value
            case "port" where entry.port == nil: entry.port = Int(value)
            case "identityfile" where entry.identityFile.isEmpty: entry.identityFile = value
            case "proxyjump" where entry.proxyJump.isEmpty: entry.proxyJump = token.arguments.joined(separator: ",")
            default: break
            }
        }
        return entry
    }

    // MARK: Editing

    public enum EditError: Error, Equatable, LocalizedError {
        case invalid([String])
        case duplicate(String)
        case notEditable(String)

        public var errorDescription: String? {
            switch self {
            case .invalid(let issues): return issues.joined(separator: "；")
            case .duplicate(let alias): return "已经有名为 \(alias) 的主机"
            case .notEditable(let alias): return "\(alias) 不在 ~/.ssh/config 自己的 Host 段里，Soleil 不改它"
            }
        }
    }

    private static let keys: [(keyword: String, name: String)] = [
        ("hostname", "HostName"), ("user", "User"), ("port", "Port"),
        ("identityfile", "IdentityFile"), ("proxyjump", "ProxyJump"),
    ]

    private static func value(_ keyword: String, of entry: SSHConfigEntry) -> String {
        switch keyword {
        case "hostname": return entry.hostName.trimmingCharacters(in: .whitespaces)
        case "user": return entry.user.trimmingCharacters(in: .whitespaces)
        case "port": return entry.port.map(String.init) ?? ""
        case "identityfile": return entry.identityFile.trimmingCharacters(in: .whitespaces)
        case "proxyjump": return entry.jumpHops.joined(separator: ",")
        default: return ""
        }
    }

    private static func render(_ name: String, _ value: String, indent: String) -> String {
        let quoted = value.contains(where: \.isWhitespace) ? "\"\(value)\"" : value
        return "\(indent)\(name) \(quoted)"
    }

    /// Adds a block, or updates the one named `original` (renaming it to `entry.alias`).
    public mutating func upsert(_ entry: SSHConfigEntry, original: String? = nil) throws(EditError) {
        let issues = entry.validationIssues()
        guard issues.isEmpty else { throw .invalid(issues) }
        let renaming = original.map { $0 != entry.alias } ?? true
        if renaming, allAliases.contains(entry.alias) { throw .duplicate(entry.alias) }

        guard let original else {
            insertBlock(for: entry)
            return
        }
        guard let block = block(for: original) else { throw .notEditable(original) }
        let current = lines
        let indent = ((block.start + 1)..<max(block.start + 1, block.end))
            .first { Self.parse(current[$0]) != nil }
            .map { String(current[$0].prefix { $0 == " " || $0 == "\t" }) } ?? "    "

        var body = Array(lines[(block.start + 1)..<block.end])
        for key in Self.keys {
            let value = Self.value(key.keyword, of: entry)
            let positions = body.indices.filter { Self.parse(body[$0])?.keyword == key.keyword }
            if value.isEmpty {
                for position in positions.reversed() { body.remove(at: position) }
            } else if let first = positions.first {
                let lineIndent = String(body[first].prefix { $0 == " " || $0 == "\t" })
                body[first] = Self.render(key.name, value, indent: lineIndent)
                // One value for single-valued keys; extra IdentityFile lines stay.
                if key.keyword != "identityfile" {
                    for position in positions.dropFirst().reversed() { body.remove(at: position) }
                }
            } else {
                let lastDirective = body.lastIndex { Self.parse($0) != nil }
                body.insert(Self.render(key.name, value, indent: indent), at: (lastDirective ?? -1) + 1)
            }
        }
        var header = lines[block.start]
        if renaming {
            let hostIndent = String(header.prefix { $0 == " " || $0 == "\t" })
            header = "\(hostIndent)Host \(entry.alias)"
        }
        lines.replaceSubrange(block.start..<block.end, with: [header] + body)
    }

    /// New blocks go before the first wildcard or Match block, since ssh takes the first value it finds.
    private mutating func insertBlock(for entry: SSHConfigEntry) {
        var block = ["Host \(entry.alias)"]
        for key in Self.keys {
            let value = Self.value(key.keyword, of: entry)
            if !value.isEmpty { block.append(Self.render(key.name, value, indent: "    ")) }
        }
        if let wildcard = blocks().first(where: \.hasWildcard) {
            // Keep comments directly above that block attached to it.
            var position = wildcard.start
            while position > 0, lines[position - 1].trimmingCharacters(in: .whitespaces).hasPrefix("#") {
                position -= 1
            }
            lines.insert(contentsOf: block + [""], at: position)
        } else {
            if let last = lines.last, !last.trimmingCharacters(in: .whitespaces).isEmpty { lines.append("") }
            lines.append(contentsOf: block)
        }
    }

    /// Removes the alias's block and the blank lines after it.
    public mutating func remove(alias: String) throws(EditError) {
        guard let block = block(for: alias) else { throw .notEditable(alias) }
        var end = block.end
        // Comments directly above the next block describe that block: keep them.
        if end < lines.count {
            while end > block.start + 1, lines[end - 1].trimmingCharacters(in: .whitespaces).hasPrefix("#") {
                end -= 1
            }
        }
        lines.removeSubrange(block.start..<end)
        // No double blank line where the block was.
        let at = block.start
        if at > 0, at < lines.count, lines[at - 1].trimmingCharacters(in: .whitespaces).isEmpty,
           lines[at].trimmingCharacters(in: .whitespaces).isEmpty {
            lines.remove(at: at)
        }
        while let last = lines.last, last.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeLast() }
    }
}

/// Loads and saves `~/.ssh/config`. Every save first copies the current file to
/// `~/.ssh/config.soleil-<time>.bak` (0600); the new text is written atomically, 0600.
public struct SSHConfigFile: Sendable {
    public let homeDirectory: URL

    public init(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) {
        self.homeDirectory = homeDirectory
    }

    public var url: URL { homeDirectory.appendingPathComponent(".ssh/config") }

    public func load() throws -> SSHConfigDocument {
        guard FileManager.default.fileExists(atPath: url.path) else { return SSHConfigDocument(text: "") }
        return SSHConfigDocument(text: try String(contentsOf: url, encoding: .utf8))
    }

    /// The backup file name for `date`, e.g. `config.soleil-20261209-231500.bak`.
    public static func backupName(at date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return "config.soleil-\(formatter.string(from: date)).bak"
    }

    /// Writes `document` if its text differs from the file. Returns the backup, if one was made.
    @discardableResult
    public func save(_ document: SSHConfigDocument, now: Date = Date()) throws -> URL? {
        let manager = FileManager.default
        let folder = url.deletingLastPathComponent()
        if !manager.fileExists(atPath: folder.path) {
            try manager.createDirectory(at: folder, withIntermediateDirectories: true,
                                        attributes: [.posixPermissions: 0o700])
        }
        let resolved = url.resolvingSymlinksInPath()
        var backup: URL?
        if let current = try? Data(contentsOf: resolved) {
            if current == Data(document.text.utf8) { return nil }
            var name = Self.backupName(at: now)
            var counter = 2
            while manager.fileExists(atPath: folder.appendingPathComponent(name).path) {
                name = Self.backupName(at: now).replacingOccurrences(of: ".bak", with: "-\(counter).bak")
                counter += 1
            }
            let target = folder.appendingPathComponent(name)
            guard manager.createFile(atPath: target.path, contents: current,
                                     attributes: [.posixPermissions: 0o600]) else {
                throw CocoaError(.fileWriteUnknown)
            }
            backup = target
        }
        let directory = resolved.deletingLastPathComponent()
        let temporary = directory.appendingPathComponent(".config.soleil-\(UUID().uuidString).tmp")
        guard manager.createFile(atPath: temporary.path, contents: Data(document.text.utf8),
                                 attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        guard Darwin.rename(temporary.path, resolved.path) == 0 else {
            let code = errno
            try? manager.removeItem(at: temporary)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
        return backup
    }
}
