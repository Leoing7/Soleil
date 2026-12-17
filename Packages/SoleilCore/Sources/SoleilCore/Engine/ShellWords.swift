import Foundation

/// Splits a string into words with POSIX-shell-like quoting, without running a shell.
///
/// Supported: whitespace separation, `'single quotes'` (literal), `"double quotes"`
/// (backslash escapes `"`, `\`, `$`, `` ` ``), and backslash escapes outside quotes.
public enum ShellWords {
    public enum SplitError: Error, Equatable {
        case unterminatedQuote
        case danglingEscape
    }

    public static func split(_ input: String) throws -> [String] {
        var words: [String] = []
        var current = ""
        var inWord = false
        var iterator = Array(input).makeIterator()

        enum State { case normal, single, double }
        var state = State.normal

        while let ch = iterator.next() {
            switch state {
            case .normal:
                if ch == " " || ch == "\t" {
                    if inWord {
                        words.append(current)
                        current = ""
                        inWord = false
                    }
                } else if ch == "'" {
                    state = .single
                    inWord = true
                } else if ch == "\"" {
                    state = .double
                    inWord = true
                } else if ch == "\\" {
                    guard let next = iterator.next() else { throw SplitError.danglingEscape }
                    current.append(next)
                    inWord = true
                } else {
                    current.append(ch)
                    inWord = true
                }
            case .single:
                if ch == "'" {
                    state = .normal
                } else {
                    current.append(ch)
                }
            case .double:
                if ch == "\"" {
                    state = .normal
                } else if ch == "\\" {
                    guard let next = iterator.next() else { throw SplitError.unterminatedQuote }
                    if ["\"", "\\", "$", "`"].contains(next) {
                        current.append(next)
                    } else {
                        current.append("\\")
                        current.append(next)
                    }
                } else {
                    current.append(ch)
                }
            }
        }

        guard state == .normal else { throw SplitError.unterminatedQuote }
        if inWord { words.append(current) }
        return words
    }

    /// Quotes a word for display in a copy-pasteable shell command.
    public static func quote(_ word: String) -> String {
        if word.isEmpty { return "''" }
        let safe = CharacterSet(charactersIn:
            "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-+/:.,=@%^")
        if word.unicodeScalars.allSatisfy({ safe.contains($0) }) {
            return word
        }
        return "'" + word.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
