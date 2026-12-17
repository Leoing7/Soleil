import SoleilCore
import XCTest

final class GridNavigationTests: XCTestCase {
    func testColumnsMatchAnAdaptiveGrid() {
        // Cards of at least 268 pt, 12 pt apart.
        XCTAssertEqual(GridNavigation.columns(width: 267, minimum: 268, spacing: 12), 1)
        XCTAssertEqual(GridNavigation.columns(width: 547, minimum: 268, spacing: 12), 1)
        XCTAssertEqual(GridNavigation.columns(width: 548, minimum: 268, spacing: 12), 2)
        XCTAssertEqual(GridNavigation.columns(width: 0, minimum: 268, spacing: 12), 1)
    }

    func testArrowsWithinAndAcrossSections() {
        // Two columns; the second group starts a new row.
        let sections = [["a", "b", "c"], ["d", "e"]]
        func move(_ from: String?, _ direction: GridNavigation.Direction) -> String? {
            GridNavigation.target(from: from, sections: sections, columns: 2, direction: direction)
        }
        XCTAssertEqual(move(nil, .right), "a")
        XCTAssertEqual(move(nil, .up), "e")
        XCTAssertEqual(move("a", .left), "a")
        XCTAssertEqual(move("b", .right), "c")
        XCTAssertEqual(move("c", .right), "d")
        XCTAssertEqual(move("b", .down), "c")   // column 2 is empty in row 2: its last item
        XCTAssertEqual(move("c", .down), "d")   // into the next group
        XCTAssertEqual(move("e", .up), "c")
        XCTAssertEqual(move("a", .up), "a")
        XCTAssertEqual(move("e", .down), "e")
        XCTAssertEqual(move("gone", .left), "e")
        XCTAssertNil(GridNavigation.target(from: nil as String?, sections: [], columns: 2, direction: .down))
    }
}
