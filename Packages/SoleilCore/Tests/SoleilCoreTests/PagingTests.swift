import XCTest
@testable import SoleilCore

final class PagingTests: XCTestCase {
    func testShortListIsOnePage() {
        let paging = Paging(total: 12, size: 50, requested: 0)
        XCTAssertEqual(paging.pageCount, 1)
        XCTAssertFalse(paging.isNeeded)
        XCTAssertEqual(paging.range, 0..<12)
    }

    func testEmptyListHasOneEmptyPage() {
        let paging = Paging(total: 0, size: 50, requested: 3)
        XCTAssertEqual(paging.pageCount, 1)
        XCTAssertEqual(paging.page, 0)
        XCTAssertEqual(paging.range, 0..<0)
        XCTAssertEqual([Int]().page(paging).count, 0)
    }

    func testLastPageIsPartial() {
        let paging = Paging(total: 120, size: 50, requested: 2)
        XCTAssertEqual(paging.pageCount, 3)
        XCTAssertEqual(paging.range, 100..<120)
        XCTAssertTrue(paging.hasPrevious)
        XCTAssertFalse(paging.hasNext)
        XCTAssertEqual(Array(Array(0..<120).page(paging)), Array(100..<120))
    }

    func testRequestedPageIsClamped() {
        XCTAssertEqual(Paging(total: 60, size: 50, requested: 9).page, 1)
        XCTAssertEqual(Paging(total: 60, size: 50, requested: -4).page, 0)
        // A filter shrank the list below the page that was open.
        XCTAssertEqual(Paging(total: 10, size: 50, requested: 1).range, 0..<10)
    }

    func testExactMultipleHasNoEmptyPage() {
        let paging = Paging(total: 100, size: 50, requested: 5)
        XCTAssertEqual(paging.pageCount, 2)
        XCTAssertEqual(paging.range, 50..<100)
    }

    func testPageContainingIndex() {
        let paging = Paging(total: 120, size: 50, requested: 0)
        XCTAssertEqual(paging.page(containing: 0), 0)
        XCTAssertEqual(paging.page(containing: 49), 0)
        XCTAssertEqual(paging.page(containing: 50), 1)
        XCTAssertEqual(paging.page(containing: 500), 2)
    }
}

final class GroupedPagingTests: XCTestCase {
    private typealias Group = (name: String, items: [Int])

    private func shown(_ groups: [Group], page: Int, size: Int) -> [Group] {
        let total = groups.reduce(0) { $0 + $1.items.count }
        return Paging(total: total, size: size, requested: page)
            .groups(groups, count: { $0.items.count }, cut: { ($0.name, Array($0.items[$1])) })
    }

    func testGroupSplitAcrossPages() {
        let groups: [Group] = [("a", Array(0..<3)), ("b", Array(3..<8)), ("c", Array(8..<10))]
        let first = shown(groups, page: 0, size: 4)
        XCTAssertEqual(first.map(\.name), ["a", "b"])
        XCTAssertEqual(first.flatMap(\.items), [0, 1, 2, 3])
        let second = shown(groups, page: 1, size: 4)
        XCTAssertEqual(second.map(\.name), ["b"])
        XCTAssertEqual(second.flatMap(\.items), [4, 5, 6, 7])
        let third = shown(groups, page: 2, size: 4)
        XCTAssertEqual(third.map(\.name), ["c"])
        XCTAssertEqual(third.flatMap(\.items), [8, 9])
    }

    func testEveryItemShowsExactlyOnce() {
        let groups: [Group] = [("a", Array(0..<51)), ("", []), ("b", Array(51..<130))]
        let pages = (0..<3).flatMap { shown(groups, page: $0, size: 50).flatMap(\.items) }
        XCTAssertEqual(pages, Array(0..<130))
    }
}
