import Foundation
import XCTest
@testable import SoleilCore

final class PixelAlignmentTests: XCTestCase {
    func testRetinaAlertsOnPhysicalMismatchAndClearsAtNativeSize() throws {
        var stats = EngineStats(t: 1000)
        stats.winW = 2552
        stats.winH = 1590
        stats.scale = 2
        let rounded = try XCTUnwrap(PixelAlignment(pixelDensity: .retina, remoteWidth: 2560, remoteHeight: 1600,
                                                   engine: stats))
        XCTAssertTrue(rounded.needsCorrection)
        XCTAssertEqual(rounded.window.width, 2552)
        XCTAssertEqual(rounded.remote.height, 1600)
        stats.winW = 2560
        stats.winH = 1600
        XCTAssertEqual(PixelAlignment(pixelDensity: .retina, remoteWidth: 2560, remoteHeight: 1600,
                                      engine: stats)?.needsCorrection, false)
    }

    func testStandardUnknownAndMissingWindowGeometryNeverAlert() {
        var stats = EngineStats(t: 1000)
        stats.winW = 2560
        stats.winH = 1600
        XCTAssertNil(PixelAlignment(pixelDensity: .standard, remoteWidth: 1280, remoteHeight: 800, engine: stats))
        XCTAssertNil(PixelAlignment(pixelDensity: nil, remoteWidth: 1280, remoteHeight: 800, engine: stats))
        stats.winH = nil
        XCTAssertNil(PixelAlignment(pixelDensity: .retina, remoteWidth: 1280, remoteHeight: 800, engine: stats))
    }

    func testGeometryUsesLogicalPointsAndSkipsFullscreenOrLegacyStats() throws {
        let wire = #"@@SOLEIL_EVENT@@ {"v":1,"type":"stats","t":1000,"winW":2560,"winH":1600,"winX":-900,"winY":125,"scale":2,"fullscreen":false}"#
        guard case .stats(var stats) = FreeRDPEventParser.parse(wire) else {
            return XCTFail("Expected window geometry stats")
        }
        XCTAssertEqual(stats.windowRestoreValue, "-900,125,1280,800")
        stats.fullscreen = true
        XCTAssertNil(stats.windowRestoreValue)
        stats.fullscreen = false
        stats.scale = 0
        XCTAssertNil(stats.windowRestoreValue)
        let legacy = try JSONDecoder().decode(EngineStats.self, from: Data(#"{"t":1000,"winW":2560,"winH":1600}"#.utf8))
        XCTAssertNil(legacy.fullscreen)
        XCTAssertNil(legacy.windowRestoreValue)
    }
}
