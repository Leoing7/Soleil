import Foundation

public enum RemoteAppGridSelection {
    public enum Direction: Sendable { case left, right, up, down }

    public enum CardPhase: Equatable, Sendable { case idle, connecting, connected }

    /// A visible popover needs its launcher even if connecting hides hover controls.
    public static func showsLauncher(phase: CardPhase, cardControlsVisible: Bool, isPresented: Bool) -> Bool {
        isPresented || phase == .connected || (phase == .idle && cardControlsVisible)
    }

    public static func handlesSearchKeys(hasMarkedText: Bool) -> Bool {
        !hasMarkedText
    }

    public static func filter(_ programs: [RemoteApp], query: String) -> [RemoteApp] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return term.isEmpty ? programs : programs.filter { $0.displayName.localizedStandardContains(term) }
    }

    public static func move(_ direction: Direction, from selection: UUID?, in programs: [RemoteApp],
                            columns: Int) -> UUID? {
        guard let first = programs.first else { return nil }
        guard let selection, let index = programs.firstIndex(where: { $0.id == selection }) else { return first.id }
        let stride = max(1, columns)
        let next: Int
        switch direction {
        case .left: next = max(0, index - 1)
        case .right: next = min(programs.count - 1, index + 1)
        case .up: next = index >= stride ? index - stride : index
        case .down:
            let hasNextRow = index / stride < (programs.count - 1) / stride
            next = hasNextRow ? min(programs.count - 1, index + stride) : index
        }
        return programs[next].id
    }
}
