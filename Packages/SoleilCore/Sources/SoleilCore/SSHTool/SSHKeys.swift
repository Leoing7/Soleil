import Darwin
import Foundation

/// 密钥: the key pairs in `~/.ssh`, the keys loaded in ssh-agent, and new keys made with
/// ssh-keygen. Private keys are never read here: only `ssh-keygen` touches them (fingerprint from
/// the `.pub`, `-y -P ""` to learn whether a passphrase is needed).
public enum SSHKeys {
    public struct Key: Identifiable, Equatable, Sendable {
        /// The private key's path, or the `.pub` path when there is no private key.
        public var path: String
        public var name: String
        public var type: String
        public var bits: Int?
        public var fingerprint: String
        public var comment: String
        public var publicKey: String
        public var hasPrivateKey: Bool
        /// nil when there is no private key or ssh-keygen could not tell.
        public var needsPassphrase: Bool?
        public var modified: Date?

        public var id: String { path }
        /// Usable for Soleil's key login: a private key that opens without a passphrase.
        public var isUsableForLogin: Bool { hasPrivateKey && needsPassphrase == false }
        /// ssh tries these names when a host sets no `IdentityFile`.
        public var isDefaultName: Bool { SSHKeys.defaultNames.contains(name) }
    }

    public struct AgentKey: Identifiable, Equatable, Sendable {
        public var bits: Int?
        public var fingerprint: String
        public var comment: String
        public var type: String
        public var id: String { fingerprint + comment }
    }

    public enum AgentState: Equatable, Sendable {
        case keys([AgentKey])
        case notRunning
    }

    public enum KeyType: String, CaseIterable, Identifiable, Sendable {
        case ed25519, ecdsa, rsa
        public var id: String { rawValue }
        public var title: String {
            switch self {
            case .ed25519: return "Ed25519"
            case .ecdsa: return "ECDSA 256"
            case .rsa: return "RSA 4096"
            }
        }
        var arguments: [String] {
            switch self {
            case .ed25519: return ["-t", "ed25519"]
            case .ecdsa: return ["-t", "ecdsa", "-b", "256"]
            case .rsa: return ["-t", "rsa", "-b", "4096"]
            }
        }
        public var defaultFileName: String { "id_" + rawValue }
    }

    public enum KeyError: Error, Equatable, Sendable {
        case invalidName
        case exists(String)
        case keygenFailed(String)

        public var message: String {
            switch self {
            case .invalidName: return "文件名只能用字母、数字、点、下划线和连字符。"
            case .exists(let name): return "~/.ssh/\(name) 已经存在。"
            case .keygenFailed(let detail): return "ssh-keygen 没有成功：\(detail)"
            }
        }
    }

    /// The identity files ssh tries by default, in its order.
    public static let defaultNames = ["id_rsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk", "id_dsa"]

    static let keygen = URL(fileURLWithPath: "/usr/bin/ssh-keygen")
    static let sshAdd = URL(fileURLWithPath: "/usr/bin/ssh-add")

    // MARK: Reading

    /// Every `*.pub` in the folder with its private key beside it (if any), sorted by name.
    public static func list(in directory: URL = SSHKeySetup.sshDirectory) async -> [Key] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        var keys: [Key] = []
        for file in names.sorted() where file.hasSuffix(".pub") && !file.hasPrefix(".") {
            let base = String(file.dropLast(4))
            let pubURL = directory.appendingPathComponent(file)
            guard let line = try? String(contentsOf: pubURL, encoding: .utf8),
                  let parsed = parsePublicKey(line) else { continue }
            let privatePath = directory.appendingPathComponent(base).path
            var isDirectory: ObjCBool = false
            let hasPrivate = FileManager.default.fileExists(atPath: privatePath, isDirectory: &isDirectory) && !isDirectory.boolValue
            let fingerprintLine = try? await RemoteCommandRunner.run(arguments: ["-l", "-E", "sha256", "-f", pubURL.path],
                                                                     timeout: .seconds(10), executableURL: keygen)
            let described = fingerprintLine.flatMap { describeFingerprint($0.text) }
            var needsPassphrase: Bool?
            if hasPrivate { needsPassphrase = !(await SSHKeySetup.opensWithoutPassphrase(privatePath)) }
            let attributes = try? FileManager.default.attributesOfItem(atPath: hasPrivate ? privatePath : pubURL.path)
            keys.append(Key(path: hasPrivate ? privatePath : pubURL.path, name: base,
                            type: parsed.type, bits: described?.bits,
                            fingerprint: described?.fingerprint ?? "", comment: parsed.comment,
                            publicKey: parsed.line, hasPrivateKey: hasPrivate, needsPassphrase: needsPassphrase,
                            modified: attributes?[.modificationDate] as? Date))
        }
        return keys
    }

    /// One `authorized_keys`-style line: type, Base64 body, optional comment.
    static func parsePublicKey(_ text: String) -> (type: String, comment: String, line: String)? {
        let line = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !line.isEmpty, !line.contains("\n") else { return nil }
        let fields = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
        guard fields.count >= 2,
              let type = fields.first.map(String.init),
              type.hasPrefix("ssh-") || type.hasPrefix("ecdsa-") || type.hasPrefix("sk-"),
              Data(base64Encoded: String(fields[1])) != nil else { return nil }
        let comment = fields.count > 2 ? String(fields[2]) : ""
        return (displayType(type), comment, line)
    }

    /// `256 SHA256:abc… comment (ED25519)` → bits and fingerprint.
    static func describeFingerprint(_ text: String) -> (bits: Int?, fingerprint: String)? {
        let fields = text.split(separator: " ")
        guard let fingerprint = fields.first(where: { $0.hasPrefix("SHA256:") }) else { return nil }
        return (fields.first.flatMap { Int($0) }, String(fingerprint))
    }

    static func displayType(_ type: String) -> String {
        switch type {
        case "ssh-ed25519": return "ed25519"
        case "ssh-rsa": return "rsa"
        case "ssh-dss": return "dsa"
        case "sk-ssh-ed25519@openssh.com": return "ed25519-sk"
        case "sk-ecdsa-sha2-nistp256@openssh.com": return "ecdsa-sk"
        default: return type.hasPrefix("ecdsa-") ? "ecdsa" : type
        }
    }

    /// `ssh-add -l`: exit 1 means a running agent without keys, 2 no agent.
    public static func agentKeys() async -> AgentState {
        guard let output = try? await RemoteCommandRunner.run(arguments: ["-l", "-E", "sha256"], timeout: .seconds(10),
                                                              executableURL: sshAdd) else { return .notRunning }
        switch output.status {
        case 0: return .keys(parseAgentList(output.text))
        case 1: return .keys([])
        default: return .notRunning
        }
    }

    /// `256 SHA256:abc comment words (ED25519)` per line.
    static func parseAgentList(_ text: String) -> [AgentKey] {
        text.split(whereSeparator: \.isNewline).compactMap { raw in
            var fields = raw.split(separator: " ").map(String.init)
            guard fields.count >= 2, fields[1].hasPrefix("SHA256:") else { return nil }
            var type = ""
            if let last = fields.last, last.hasPrefix("("), last.hasSuffix(")") {
                type = String(last.dropFirst().dropLast()).lowercased()
                fields.removeLast()
            }
            return AgentKey(bits: Int(fields[0]), fingerprint: fields[1],
                            comment: fields.dropFirst(2).joined(separator: " "), type: type)
        }
    }

    // MARK: Hosts using a key

    /// The aliases whose `IdentityFile` is this key, plus, for a key with a default name, the hosts
    /// that set none (ssh tries the default names for them).
    public static func hosts(using key: Key, among records: [SSHHostRecord],
                             homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) -> [String] {
        let target = URL(fileURLWithPath: key.path).standardizedFileURL.path
        return records.filter { record in
            let file = record.entry.identityFile.trimmingCharacters(in: .whitespaces)
            if file.isEmpty { return key.isDefaultName && key.hasPrivateKey }
            return expand(file, home: homeDirectory) == target
        }.map(\.alias)
    }

    /// Where an `IdentityFile` value points (`~`, relative names under `~/.ssh`).
    public static func resolvedPath(of identityFile: String,
                                    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) -> String {
        expand(identityFile.trimmingCharacters(in: .whitespaces), home: homeDirectory)
    }

    static func expand(_ path: String, home: URL) -> String {
        var path = path
        if path.hasPrefix("\""), path.hasSuffix("\""), path.count >= 2 { path = String(path.dropFirst().dropLast()) }
        if path == "~" { return home.standardizedFileURL.path }
        if path.hasPrefix("~/") { return home.appendingPathComponent(String(path.dropFirst(2))).standardizedFileURL.path }
        if !path.hasPrefix("/") { return home.appendingPathComponent(".ssh").appendingPathComponent(path).standardizedFileURL.path }
        return URL(fileURLWithPath: path).standardizedFileURL.path
    }

    // MARK: Making a key

    public static func isValidFileName(_ name: String) -> Bool {
        guard (1...64).contains(name.count), !name.hasPrefix("."), !name.hasPrefix("-"), !name.hasSuffix(".pub") else {
            return false
        }
        return name.unicodeScalars.allSatisfy {
            $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "._-".unicodeScalars.contains($0))
        }
    }

    /// The first free `id_<type>`, `id_<type>_2`, …
    public static func suggestedFileName(for type: KeyType, in directory: URL = SSHKeySetup.sshDirectory) -> String {
        let base = type.defaultFileName
        var name = base
        var index = 2
        while FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path)
            || FileManager.default.fileExists(atPath: directory.appendingPathComponent(name + ".pub").path) {
            name = "\(base)_\(index)"
            index += 1
        }
        return name
    }

    /// A new key without a passphrase (ssh-keygen takes one only from argv or a terminal, both
    /// against the password rules), private file 0600, folder 0700.
    @discardableResult
    public static func generate(name: String, type: KeyType, comment: String,
                                in directory: URL = SSHKeySetup.sshDirectory) async throws(KeyError) -> String {
        guard isValidFileName(name) else { throw .invalidName }
        let path = directory.appendingPathComponent(name).path
        guard !FileManager.default.fileExists(atPath: path), !FileManager.default.fileExists(atPath: path + ".pub") else {
            throw .exists(name)
        }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        let safeComment = String(comment.unicodeScalars.filter { $0.isASCII && $0.value >= 0x20 && $0.value != 0x7f }
            .map(Character.init)).trimmingCharacters(in: .whitespaces)
        let output: RemoteCommandOutput
        do {
            output = try await RemoteCommandRunner.run(
                arguments: ["-q"] + type.arguments + ["-N", "", "-C", safeComment, "-f", path],
                timeout: .seconds(30), executableURL: keygen)
        } catch {
            throw .keygenFailed(error.message)
        }
        guard output.succeeded else { throw .keygenFailed(output.stderr.last ?? "退出码 \(output.status)") }
        chmod(path, 0o600)
        return path
    }
}
