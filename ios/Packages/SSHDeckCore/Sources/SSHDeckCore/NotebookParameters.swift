import Foundation

public struct NotebookParameter: Codable, Equatable, Sendable {
    public let name: String
    public let defaultValue: String
    public let options: [String]?
}

public enum NotebookParameters {
    private static var placeholder: Regex<(Substring, Substring)> { /\{\{([^{}]*)\}\}/ }
    private static var legacy: Regex<(Substring, Substring, Substring?)> { /\s*([^{}=\n]{1,40}?)\s*(?:=([^{}\n]*))?/ }

    public static func parameters(in text: String) -> [NotebookParameter] {
        var names: Set<String> = []
        return text.matches(of: placeholder).compactMap { match in
            guard let parameter = parse(match.1), names.insert(parameter.name).inserted else { return nil }
            return parameter
        }
    }

    public static func filling(_ text: String, values: [String: String]) -> String {
        var result = ""
        var cursor = text.startIndex
        for match in text.matches(of: placeholder) {
            result += text[cursor..<match.range.lowerBound]
            if let parameter = parse(match.1) {
                let input = values[parameter.name]
                if let input, parameter.options?.contains(input) ?? true { result += input }
                else { result += parameter.defaultValue }
            } else {
                result += text[match.range]
            }
            cursor = match.range.upperBound
        }
        result += text[cursor...]
        return result
    }

    private static func parse(_ body: Substring) -> NotebookParameter? {
        let fields = body.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        let field = fields.first ?? ""
        let defaultText = fields.count == 2 ? String(fields[1]) : nil
        if defaultText?.contains("\n") == true { return nil }
        if let pipe = field.firstIndex(of: "|") {
            let name = field[..<pipe].trimmingCharacters(in: .whitespacesAndNewlines)
            let list = field[field.index(after: pipe)...]
            if !name.isEmpty, name.utf16.count <= 40, !name.contains("\n"),
               list.contains(","), !list.contains("\n") {
                var seen: Set<String> = []
                let values = list.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty && seen.insert($0).inserted }
                if values.count > 1 {
                    let preferred = defaultText?.trimmingCharacters(in: .whitespacesAndNewlines)
                    return NotebookParameter(name: name, defaultValue: preferred.flatMap { values.contains($0) ? $0 : nil } ?? values[0],
                                             options: values)
                }
            }
        }
        let trimmed = field.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.utf16.count <= 40, !trimmed.contains("\n"), let match = body.wholeMatch(of: legacy) else { return nil }
        return NotebookParameter(name: String(match.1), defaultValue: match.2.map { String($0) } ?? "", options: nil)
    }
}
