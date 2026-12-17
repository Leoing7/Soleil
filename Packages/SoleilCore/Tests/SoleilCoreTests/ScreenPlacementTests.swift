import CoreGraphics
import XCTest
@testable import SoleilCore

final class ScreenPlacementTests: XCTestCase {
    // A 1512×982 laptop screen with a 2560×1440 screen to its left, tops aligned.
    let laptop = CGRect(x: 0, y: 0, width: 1512, height: 982)
    let external = CGRect(x: -2560, y: -458, width: 2560, height: 1440)

    func testCentreIsInSDLPoints() {
        XCTAssertEqual(ScreenPlacement.sdlCenter(of: laptop, primaryHeight: 982), "756,491")
        XCTAssertEqual(ScreenPlacement.sdlCenter(of: external, primaryHeight: 982), "-1280,720")
    }

    func testARememberedWindowIsOnTheScreenItsCentreIsOn() {
        let onLaptop = "100,80,1200,800"
        XCTAssertTrue(ScreenPlacement.window(onLaptop, isOn: laptop, primaryHeight: 982))
        XCTAssertFalse(ScreenPlacement.window(onLaptop, isOn: external, primaryHeight: 982))
        let onExternal = "-2400,100,1600,1000"
        XCTAssertTrue(ScreenPlacement.window(onExternal, isOn: external, primaryHeight: 982))
        XCTAssertFalse(ScreenPlacement.window("bad", isOn: laptop, primaryHeight: 982))
    }

    func testPreferredScreenDecodesOldAndNewProfiles() throws {
        let old = try JSONDecoder().decode(DisplayOptions.self, from: Data(#"{"windowMode":"fullscreen"}"#.utf8))
        XCTAssertNil(old.preferredScreen)
        var options = DisplayOptions()
        options.preferredScreen = .init(id: "37D8832A-2D66-02CA-B9F7-8F30A301B230", name: "LG HDR 4K")
        let again = try JSONDecoder().decode(DisplayOptions.self, from: JSONEncoder().encode(options))
        XCTAssertEqual(again, options)
        let broken = try JSONDecoder().decode(DisplayOptions.self,
                                              from: Data(#"{"preferredScreen":{"name":1}}"#.utf8))
        XCTAssertNil(broken.preferredScreen)
    }
}
