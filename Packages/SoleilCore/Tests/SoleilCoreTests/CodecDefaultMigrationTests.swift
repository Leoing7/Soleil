import Foundation
@testable import SoleilCore
import XCTest

final class CodecDefaultMigrationTests: XCTestCase {
    func testNewDevicesUseAVC444AndOfferAVC420Too() throws {
        let profile = ConnectionProfile(name: "测试机", host: "192.0.2.10", username: "user")
        XCTAssertEqual(profile.display.codec, .avc444)
        XCTAssertEqual(DisplayOptions.Codec.allCases.first, .avc444)
        let arguments = try FreeRDPArgBuilder().previewArguments(for: profile)
        XCTAssertTrue(arguments.contains("/gfx:AVC444,AVC420,small-cache:off"))
        // A stored device without a codec gets the default.
        let decoded = try JSONDecoder().decode(DisplayOptions.self, from: Data("{}".utf8))
        XCTAssertEqual(decoded.codec, .avc444)
    }

    func testDevicesOnTheFormerDefaultMoveOnce() throws {
        let now = Date(timeIntervalSince1970: 1_796_400_000)
        var old = ConnectionProfile(name: "旧", host: "192.0.2.10", username: "user")
        old.display.codec = .avc420
        old.modifiedAt = Date(timeIntervalSince1970: 1_796_000_000)
        var undated = old
        undated.id = UUID()
        undated.modifiedAt = nil
        var chosenLater = old
        chosenLater.id = UUID()
        chosenLater.modifiedAt = CodecDefaultMigration.cutoff
        var progressive = old
        progressive.id = UUID()
        progressive.display.codec = .progressive

        let moved = try XCTUnwrap(CodecDefaultMigration.migrated([old, undated, chosenLater, progressive], now: now))
        XCTAssertEqual(moved.map(\.display.codec), [.avc444, .avc444, .avc420, .progressive])
        XCTAssertEqual(moved.map(\.modifiedAt), [now, now, CodecDefaultMigration.cutoff, old.modifiedAt])
        XCTAssertEqual(moved[0].id, old.id)
        XCTAssertNil(CodecDefaultMigration.migrated(moved, now: now))
    }
}
