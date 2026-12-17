import XCTest
@testable import SoleilCore

final class EngineControlProtocolTests: XCTestCase {
    func testCommandsUseTheEngineWireFormat() throws {
        func json(_ command: EngineControlCommand) throws -> [String: Any] {
            let data = try JSONEncoder().encode(EngineControlRequest(id: 7, command: command))
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        XCTAssertEqual(try json(.fullscreen(.on))["id"] as? Int, 7)
        XCTAssertEqual(try json(.fullscreen(.on))["on"] as? Bool, true)
        XCTAssertEqual(try json(.fullscreen(.off))["on"] as? Bool, false)
        XCTAssertEqual(try json(.fullscreen(.toggle))["on"] as? String, "toggle")
        XCTAssertEqual(try json(.statsInterval(milliseconds: 250))["intervalMs"] as? Int, 250)
        XCTAssertEqual(try json(.typeText("测试\ntext"))["text"] as? String, "测试\ntext")
        XCTAssertEqual(try json(.screenshot(path: "/tmp/capture.png"))["path"] as? String, "/tmp/capture.png")
        XCTAssertEqual(try json(.ctrlAltDel)["cmd"] as? String, "ctrl-alt-del")
        XCTAssertEqual(try json(.disconnect)["cmd"] as? String, "disconnect")
        XCTAssertEqual(try json(.pixelAlign)["cmd"] as? String, "pixel-align")
    }

    func testTrayPresentationPassesTheDockGroupAndItsWindowIDs() throws {
        let app = RemoteAppTrayGroup(key: "app:cc-switch", name: "CC Switch", iconPath: nil, windows: [14, 19])
        let payload = try JSONEncoder().encode(EngineControlRequest(id: 8, command: .railTrayGroups([app])))
        let request = try XCTUnwrap(JSONSerialization.jsonObject(with: payload) as? [String: Any])
        XCTAssertEqual(request["cmd"] as? String, "rail-tray-groups")
        let group = try XCTUnwrap((request["groups"] as? [[String: Any]])?.first)
        XCTAssertEqual(group["name"] as? String, "CC Switch")
        XCTAssertEqual(group["windows"] as? [Int], [14, 19])
        XCTAssertNil(group["iconPath"])
    }

    func testParsesStatsAndControlEvents() {
        var stats = EngineStats(t: 1000)
        stats.ch = ["rdpgfx": [4, 2]]
        stats.loopback = true
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"stats","t":1000,"ch":{"rdpgfx":[4,2]},"loopback":true}"#),
                       .stats(stats))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"autodetect","rttMs":7,"bandwidthKbps":20000}"#),
                       .autodetect(.init(bandwidthKbps: 20000, rttMs: 7)))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"drop","paths":["/tmp/a.txt"]}"#), .drop(paths: ["/tmp/a.txt"]))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"hotkey","name":"hud"}"#), .hotkey(.hud))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"hotkey","name":"future"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"stats","t":-1}"#))
    }
}
