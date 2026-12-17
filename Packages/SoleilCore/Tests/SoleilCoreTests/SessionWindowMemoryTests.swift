import Foundation
@testable import SoleilCore
import XCTest

final class SessionWindowMemoryTests: XCTestCase {
    private var defaults: UserDefaults!
    private var suite: String!

    override func setUp() {
        suite = "SessionWindowMemoryTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suite)
    }

    private func stats(x: Int = 120, y: Int = 80, width: Int = 2400, height: Int = 1600,
                       scale: Double = 2, fullscreen: Bool = false) -> EngineStats {
        var stats = EngineStats(t: 1000)
        stats.winX = x
        stats.winY = y
        stats.winW = width
        stats.winH = height
        stats.scale = scale
        stats.fullscreen = fullscreen
        return stats
    }

    func testRemembersTheLastWindowedFramePerDevice() {
        let memory = SessionWindowMemory(defaults: defaults)
        let first = UUID(), second = UUID()
        XCTAssertNil(memory.frame(for: first))

        memory.remember(stats(), for: first)
        memory.remember(stats(x: -900, y: 40, width: 1280, height: 800, scale: 1), for: second)
        XCTAssertEqual(memory.frame(for: first), "120,80,1200,800")
        XCTAssertEqual(memory.frame(for: second), "-900,40,1280,800")

        // A later session overwrites it, and another store reads the same preferences.
        memory.remember(stats(x: 10, y: 20), for: first)
        XCTAssertEqual(SessionWindowMemory(defaults: defaults).frame(for: first), "10,20,1200,800")
    }

    func testFullScreenOrMissingWindowKeepsTheEarlierFrame() {
        let memory = SessionWindowMemory(defaults: defaults)
        let id = UUID()
        memory.remember(stats(), for: id)
        memory.remember(stats(x: 0, y: 0, fullscreen: true), for: id)
        memory.remember(EngineStats(t: 2000), for: id)
        memory.remember(nil, for: id)
        XCTAssertEqual(memory.frame(for: id), "120,80,1200,800")

        memory.forget(id)
        XCTAssertNil(memory.frame(for: id))
    }

    func testStoredValuesAreCheckedBeforeUse() {
        let good = UUID(), bad = UUID(), huge = UUID(), empty = UUID()
        defaults.set([good.uuidString: "1,2,3,4", bad.uuidString: "1,2,3",
                      huge.uuidString: "1,2,3,400000", empty.uuidString: "1,2,0,4"],
                     forKey: SessionWindowMemory.defaultsKey)
        let memory = SessionWindowMemory(defaults: defaults)
        XCTAssertEqual(memory.frame(for: good), "1,2,3,4")
        XCTAssertNil(memory.frame(for: bad))
        XCTAssertNil(memory.frame(for: huge))
        XCTAssertNil(memory.frame(for: empty))

        defaults.set("not a dictionary", forKey: SessionWindowMemory.defaultsKey)
        XCTAssertNil(memory.frame(for: good))
    }

    func testTheSessionStartsAtTheRememberedWindowSize() throws {
        let screen = ScreenSize(width: 1512, height: 920, scale: 2, fullWidth: 1512, fullHeight: 982)
        let fitted = SessionWindowMemory.screen(screen, fitting: "120,80,1200,800")
        XCTAssertEqual(fitted, ScreenSize(width: 1200, height: 800, scale: 2, fullWidth: 1512, fullHeight: 982))
        let arguments = try FreeRDPArgBuilder().previewArguments(for: ConnectionProfile(name: "测试机", host: "192.0.2.10", username: "user"),
                                                                 screen: fitted)
        XCTAssertTrue(arguments.contains("/size:2400x1600"))

        // Larger than this screen: the screen; smaller than any session, or no frame: unchanged.
        XCTAssertEqual(SessionWindowMemory.screen(screen, fitting: "0,0,3000,2000"), screen)
        XCTAssertEqual(SessionWindowMemory.screen(screen, fitting: "0,0,500,400"), screen)
        XCTAssertEqual(SessionWindowMemory.screen(screen, fitting: nil), screen)
        XCTAssertEqual(SessionWindowMemory.screen(screen, fitting: "bad"), screen)
    }

    func testAppliesOnlyWhereTheWindowSizesTheDesktop() {
        var profile = ConnectionProfile(host: "192.0.2.10")
        XCTAssertTrue(SessionWindowMemory.applies(to: profile))

        var fullscreen = profile
        fullscreen.display.windowMode = .fullscreen
        var fixed = profile
        fixed.resolution = .fixed(1920, 1080)
        var standard = profile
        standard.display.pixelDensity = .standard
        profile.display.dynamicResolution = false
        for other in [fullscreen, fixed, standard, profile] {
            XCTAssertFalse(SessionWindowMemory.applies(to: other))
        }
    }
}
