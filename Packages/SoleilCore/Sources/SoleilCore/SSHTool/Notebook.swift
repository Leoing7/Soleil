import Foundation

/// 笔记本: saved commands (with `{{参数}}`), notes and passwords, for all hosts or one.
/// Passwords are never in this record: they live in the Keychain as `ssh-note:<id>`.
public struct NotebookItem: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, CaseIterable, Sendable {
        case command, note, password

        public var title: String {
            switch self {
            case .command: return "指令"
            case .note: return "笔记"
            case .password: return "密码"
            }
        }
    }

    public var id: UUID
    public var kind: Kind
    public var title: String
    /// The command or the note; empty for passwords.
    public var body: String
    /// nil: every host.
    public var host: String?
    public var updatedAt: Date

    public init(id: UUID = UUID(), kind: Kind, title: String, body: String = "", host: String? = nil,
                updatedAt: Date = Date()) {
        self.id = id
        self.kind = kind
        self.title = title
        self.body = body
        self.host = host
        self.updatedAt = updatedAt
    }

    /// `{{name}}` placeholders in order of first use.
    public var parameters: [String] {
        Self.parameters(in: body)
    }

    static let pattern = try! NSRegularExpression(pattern: #"\{\{\s*([^{}\n]+?)\s*\}\}"#)

    public static func parameters(in text: String) -> [String] {
        var seen: Set<String> = []
        let range = NSRange(text.startIndex..., in: text)
        return pattern.matches(in: text, range: range).compactMap { match in
            guard let name = Range(match.range(at: 1), in: text).map({ String(text[$0]) }) else { return nil }
            return seen.insert(name).inserted ? name : nil
        }
    }

    /// The command with every placeholder replaced; missing values become empty.
    public func filled(_ values: [String: String]) -> String {
        let text = body
        var result = ""
        var last = text.startIndex
        let range = NSRange(text.startIndex..., in: text)
        for match in Self.pattern.matches(in: text, range: range) {
            guard let whole = Range(match.range, in: text), let nameRange = Range(match.range(at: 1), in: text) else {
                continue
            }
            result += text[last..<whole.lowerBound]
            result += values[String(text[nameRange])] ?? ""
            last = whole.upperBound
        }
        result += text[last...]
        return result
    }

    public static let secretPrefix = "ssh-note:"
    public var secretAccount: String { Self.secretPrefix + id.uuidString }
    public var secretBinding: String { "note:" + id.uuidString }

    public func applies(to alias: String?) -> Bool { host == nil || host == alias }
}
