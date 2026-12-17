import Foundation
import XCTest
@testable import SoleilCore

final class BitmapCacheTests: XCTestCase {
    func testManagementOnlyTouchesPerDeviceCachesAndKeepsLiveFiles() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = BitmapCache(directory: directory)
        let liveID = UUID()
        let oldID = UUID()
        XCTAssertEqual(try cache.size(), 0)

        try Data([1]).write(to: cache.prepare(for: liveID))
        try Data([2, 3]).write(to: cache.prepare(for: oldID))
        let untouched = directory.appendingPathComponent("other.bcd")
        try Data([4, 5, 6]).write(to: untouched)

        XCTAssertEqual(try cache.size(), 3)
        try cache.clear(keeping: [liveID])
        XCTAssertEqual(try cache.size(), 1)
        XCTAssertEqual(try Data(contentsOf: untouched), Data([4, 5, 6]))
        try cache.remove(for: liveID)
        try cache.remove(for: liveID)
        XCTAssertEqual(try cache.size(), 0)
    }

    func testRefusesToOpenASymlinkAsAnEngineCache() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = BitmapCache(directory: directory)
        let id = UUID()
        let target = try cache.prepare(for: id)
        let other = directory.appendingPathComponent("other")
        try Data([1]).write(to: other)
        try FileManager.default.createSymbolicLink(at: target, withDestinationURL: other)

        XCTAssertThrowsError(try cache.prepare(for: id))
        try cache.remove(for: id)
        XCTAssertEqual(try Data(contentsOf: other), Data([1]))
    }
}
