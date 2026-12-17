import Foundation

/// One page of a long list. Lists show at most `size` items at a time; the page bar appears
/// only when there is more than one page.
public struct Paging: Equatable, Sendable {
    /// Rows in lists and tables.
    public static let listSize = 50
    /// Cards in grids: divides evenly into rows of 2, 3, 4, 6 or 8.
    public static let gridSize = 48

    public let total: Int
    public let size: Int
    /// Zero-based, always inside `0..<pageCount`.
    public let page: Int
    public let pageCount: Int

    /// `requested` may be out of range (the list shrank, or a filter changed): it is clamped.
    public init(total: Int, size: Int, requested: Int) {
        self.total = max(0, total)
        self.size = max(1, size)
        pageCount = max(1, (self.total + self.size - 1) / self.size)
        page = min(max(0, requested), pageCount - 1)
    }

    public var range: Range<Int> {
        let start = page * size
        return start..<min(total, start + size)
    }

    public var isNeeded: Bool { pageCount > 1 }
    public var hasPrevious: Bool { page > 0 }
    public var hasNext: Bool { page < pageCount - 1 }

    /// The page holding the item at `index` of the whole list.
    public func page(containing index: Int) -> Int {
        min(max(0, index) / size, pageCount - 1)
    }
}

public extension Array {
    func page(_ paging: Paging) -> ArraySlice<Element> {
        let range = paging.range.clamped(to: indices)
        return self[range]
    }
}

public extension Paging {
    /// A grouped list cut to this page: the groups keep their order, and a group split by a page
    /// boundary shows its part on each page. `cut` returns the group with only the items in the range.
    func groups<Group>(_ groups: [Group], count: (Group) -> Int, cut: (Group, Range<Int>) -> Group) -> [Group] {
        let range = self.range
        var start = 0
        var shown: [Group] = []
        for group in groups {
            let end = start + count(group)
            let lower = Swift.max(start, range.lowerBound), upper = Swift.min(end, range.upperBound)
            if lower < upper { shown.append(cut(group, (lower - start)..<(upper - start))) }
            start = end
        }
        return shown
    }
}
