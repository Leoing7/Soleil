// Soleil addition (not upstream): read access the SSH terminal needs.
#if os(macOS)
import AppKit

extension TerminalView {
    /// The text of the line the cursor is on, right-trimmed (prompt detection).
    public func soleilCursorLineText() -> String {
        withTerminal { terminal in
            terminal.getLine(row: terminal.buffer.y)?.translateToString(trimRight: true) ?? ""
        }
    }

    /// The directory the remote shell reported with OSC 7, if any.
    public func soleilHostDirectory() -> String? {
        withTerminal { $0.hostCurrentDirectory }
    }
}
#endif
