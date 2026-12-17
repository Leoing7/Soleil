import Darwin
import Foundation

/// A literal Host alias found in the user's OpenSSH configuration.
public struct SSHHostSuggestion: Identifiable, Hashable, Sendable {
    public let name: String
    /// The address for a new RDP device. SSH itself still receives the alias.
    public let hostName: String
    public let options: SSHTunnelOptions

    public var id: String { name }

    public var menuTitle: String {
        var endpoint = options
        endpoint.host = hostName
        return name == endpoint.summary ? name : "\(name)（\(endpoint.summary)）"
    }
}

/// Reads ~/.ssh/config and its Includes without running ssh or evaluating Match commands.
public struct SSHHostImport: Sendable {
    public let homeDirectory: URL

    public init(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) {
        self.homeDirectory = homeDirectory
    }

    public var sshConfigURL: URL { homeDirectory.appendingPathComponent(".ssh/config") }

    public func suggestions() -> [SSHHostSuggestion] {
        var reader = ConfigReader(home: homeDirectory)
        return reader.suggestions(in: sshConfigURL)
    }
}

private struct ConfigReader {
    private static let maxLoadsPerTraversal = 1_024
    let home: URL
    var files: [URL: [Directive]] = [:]
    private var remainingLoads = maxLoadsPerTraversal
    private var exhausted = false

    init(home: URL) {
        self.home = home
    }

    private enum Scope {
        case global, host([String]), match

        func contains(_ alias: String) -> Bool {
            switch self {
            case .global: return true
            case .match: return false
            case .host(let patterns):
                var found = false
                for pattern in patterns {
                    if pattern.hasPrefix("!") {
                        if Self.matches(String(pattern.dropFirst()), alias) { return false }
                    } else if Self.matches(pattern, alias) {
                        found = true
                    }
                }
                return found
            }
        }

        private static func matches(_ pattern: String, _ alias: String) -> Bool {
            // Host patterns use * and ?. Brackets and backslashes are literal there.
            let escaped = pattern.replacingOccurrences(of: #"\"#, with: #"\\"#)
                .replacingOccurrences(of: "[", with: #"\["#)
            return fnmatch(escaped, alias, 0) == 0
        }
    }

    struct Directive {
        var name: String
        var arguments: [String]

        init?(_ line: Substring) {
            let trimmed = line.drop(while: \.isWhitespace)
            let name = trimmed.prefix { !$0.isWhitespace && $0 != "=" }
            guard !name.isEmpty, !name.hasPrefix("#") else { return nil }
            self.name = name.lowercased()

            var rest = trimmed.dropFirst(name.count).drop(while: \.isWhitespace)
            if rest.first == "=" { rest = rest.dropFirst() }
            var arguments: [String] = []
            var word = ""
            var quote: Character?
            var started = false
            var iterator = rest.makeIterator()
            while let character = iterator.next() {
                if character == "\\", let next = iterator.next() {
                    word.append(next)
                } else if let currentQuote = quote {
                    if character == currentQuote { quote = nil }
                    else { word.append(character) }
                } else if character == "#" {
                    break
                } else if character.isWhitespace {
                    if started { arguments.append(word) }
                    word = ""
                    started = false
                    continue
                } else if character == "\"" || character == "'" {
                    quote = character
                } else {
                    word.append(character)
                }
                started = true
            }
            guard quote == nil else { return nil }
            if started { arguments.append(word) }
            self.arguments = arguments
        }
    }

    mutating func suggestions(in url: URL) -> [SSHHostSuggestion] {
        var aliases: [String] = []
        var seen: Set<String> = []
        resetTraversalBudget()
        collectAliases(at: url, stack: [], parents: [], aliases: &aliases, seen: &seen)
        // Aliases discovered before a cutoff can still have a complete option traversal.
        var suggestions: [SSHHostSuggestion] = []
        for alias in aliases {
            var values: [String: String] = [:]
            resetTraversalBudget()
            collectOptions(for: alias, at: url, stack: [], values: &values)
            // Partial options can change the endpoint or drop a required jump host.
            guard !exhausted else { continue }

            let configuredHost = values["hostname"]?.replacingOccurrences(of: "%h", with: alias)
            let host = configuredHost.flatMap { SSHTunnelOptions.isSafeWord($0) ? $0 : nil } ?? alias
            let port = values["port"].flatMap(Int.init).flatMap { (1...65535).contains($0) ? $0 : nil }
            let user = values["user"].flatMap { SSHTunnelOptions.isSafeWord($0) ? $0 : nil } ?? ""
            let jump = values["proxy"].flatMap { Self.validJump($0) ? $0 : nil } ?? ""
            // The alias preserves native handling of IdentityFile (which may repeat) and other directives.
            let options = SSHTunnelOptions(enabled: true, host: alias, port: port, username: user, jumpHosts: jump)
            suggestions.append(SSHHostSuggestion(name: alias, hostName: host, options: options))
        }
        return suggestions
    }

    private mutating func resetTraversalBudget() {
        remainingLoads = Self.maxLoadsPerTraversal
        exhausted = false
    }

    private mutating func collectAliases(at url: URL, stack: [URL], parents: [Scope],
                                        aliases: inout [String], seen: inout Set<String>) {
        guard let entry = load(url, stack: stack) else { return }
        var scope = Scope.global
        for directive in entry.directives {
            switch directive.name {
            case "host":
                scope = .host(directive.arguments)
                for alias in directive.arguments where Self.literalAlias(alias) &&
                    scope.contains(alias) && parents.allSatisfy({ $0.contains(alias) }) && seen.insert(alias).inserted {
                    aliases.append(alias)
                }
            case "match":
                scope = .match
            case "include":
                if case .match = scope { continue }
                for file in includeFiles(directive.arguments) {
                    collectAliases(at: file, stack: stack + [entry.url], parents: parents + [scope],
                                   aliases: &aliases, seen: &seen)
                    if exhausted { return }
                }
            default:
                break
            }
        }
    }

    private mutating func collectOptions(for alias: String, at url: URL, stack: [URL],
                                         values: inout [String: String]) {
        guard let entry = load(url, stack: stack) else { return }
        var scope = Scope.global
        for directive in entry.directives {
            switch directive.name {
            case "host":
                scope = .host(directive.arguments)
            case "match":
                scope = .match
            default:
                guard scope.contains(alias) else { continue }
                switch directive.name {
                case "include":
                    for file in includeFiles(directive.arguments) {
                        collectOptions(for: alias, at: file, stack: stack + [entry.url], values: &values)
                        if exhausted { return }
                    }
                case "hostname", "port", "user":
                    if values[directive.name] == nil, directive.arguments.count == 1 {
                        values[directive.name] = directive.arguments.first
                    }
                case "proxyjump", "proxycommand":
                    if values["proxy"] == nil, let first = directive.arguments.first {
                        // ProxyJump and ProxyCommand share precedence. An earlier ProxyCommand
                        // remains in OpenSSH rather than turning a later ProxyJump into -J.
                        values["proxy"] = directive.name == "proxyjump" ? first : ""
                    }
                default:
                    break
                }
            }
        }
    }

    private mutating func load(_ url: URL, stack: [URL]) -> (url: URL, directives: [Directive])? {
        // Reusing cached directives still expands the Include and consumes traversal work.
        guard remainingLoads > 0 else {
            exhausted = true
            return nil
        }
        remainingLoads -= 1
        guard stack.count <= 16, !Self.isSSHDeckPath(url) else { return nil }
        let resolved = url.resolvingSymlinksInPath().standardizedFileURL
        guard !Self.isSSHDeckPath(resolved), !stack.contains(resolved) else { return nil }
        if let cached = files[resolved] { return (resolved, cached) }
        guard (try? resolved.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
              let text = try? String(contentsOf: resolved, encoding: .utf8) else { return nil }
        let directives = text.split(whereSeparator: \.isNewline).compactMap(Directive.init)
        files[resolved] = directives
        return (resolved, directives)
    }

    private static func isSSHDeckPath(_ url: URL) -> Bool {
        url.pathComponents.contains { $0.caseInsensitiveCompare("SSH Deck") == .orderedSame }
    }

    private func includeFiles(_ arguments: [String]) -> [URL] {
        arguments.flatMap { path -> [URL] in
            guard !path.isEmpty, !path.contains("\0") else { return [] }
            let pattern: String
            if path.hasPrefix("~/") {
                pattern = home.path + "/" + path.dropFirst(2)
            } else if path.hasPrefix("/") || path.hasPrefix("~") {
                pattern = path
            } else {
                pattern = home.path + "/.ssh/" + path
            }
            var matches = glob_t()
            defer { globfree(&matches) }
            guard glob(pattern, GLOB_TILDE, nil, &matches) == 0, let entries = matches.gl_pathv else { return [] }
            return (0..<matches.gl_pathc).compactMap { index in
                entries[index].map { URL(fileURLWithPath: String(cString: $0)) }
            }.sorted { $0.path.utf8.lexicographicallyPrecedes($1.path.utf8) }
        }
    }

    private static func literalAlias(_ alias: String) -> Bool {
        SSHTunnelOptions.isSafeWord(alias) && !alias.contains(where: { "*?!".contains($0) })
    }

    private static func validJump(_ jump: String) -> Bool {
        guard jump.caseInsensitiveCompare("none") != .orderedSame, SSHTunnelOptions.isSafeWord(jump) else {
            return false
        }
        return jump.split(separator: ",", omittingEmptySubsequences: false).allSatisfy { hop in
            let endpoint = hop.hasPrefix("ssh://") ? hop.dropFirst(6) : hop
            return !endpoint.isEmpty && endpoint.first != "-" && endpoint.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
                    || "_.-:@[]%".utf8.contains($0)
            }
        }
    }
}
