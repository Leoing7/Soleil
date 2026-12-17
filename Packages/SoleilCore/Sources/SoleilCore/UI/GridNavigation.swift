import Foundation

/// Arrow keys in a card grid laid out row by row, where every section (a group of hosts) starts a
/// new row: ← and → walk the items in order, ↑ and ↓ go to the same column a row away (the last
/// item of a shorter row when that column is empty).
public enum GridNavigation {
    public enum Direction: Sendable {
        case left, right, up, down
    }

    /// How many columns an adaptive grid of `minimum`-wide items with `spacing` fits in `width`.
    public static func columns(width: Double, minimum: Double, spacing: Double) -> Int {
        guard width > 0, minimum > 0 else { return 1 }
        return max(1, Int(((width + spacing) / (minimum + spacing)).rounded(.down)))
    }

    /// The item to select next. With nothing selected (or the selection gone), → and ↓ pick the
    /// first item and ← and ↑ the last; nil only when there are no items.
    public static func target<ID: Equatable>(from current: ID?, sections: [[ID]], columns: Int,
                                             direction: Direction) -> ID? {
        let items = sections.flatMap { $0 }
        guard !items.isEmpty else { return nil }
        guard let current, let index = items.firstIndex(of: current) else {
            switch direction {
            case .right, .down: return items.first
            case .left, .up: return items.last
            }
        }
        switch direction {
        case .left: return items[max(index - 1, 0)]
        case .right: return items[min(index + 1, items.count - 1)]
        case .up, .down:
            let width = max(columns, 1)
            let rows = sections.flatMap { section in
                stride(from: 0, to: section.count, by: width).map { Array(section[$0..<min($0 + width, section.count)]) }
            }
            guard let row = rows.firstIndex(where: { $0.contains(current) }),
                  let column = rows[row].firstIndex(of: current) else { return current }
            let next = direction == .up ? row - 1 : row + 1
            guard rows.indices.contains(next) else { return current }
            return rows[next][min(column, rows[next].count - 1)]
        }
    }
}
