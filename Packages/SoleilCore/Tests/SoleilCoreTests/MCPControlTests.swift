import Foundation
import XCTest
@testable import SoleilCore

final class MCPControlTests: XCTestCase {
    private func parse(_ name: String, _ arguments: [String: MCPJSON]) -> AIControlTools.Request? {
        try? AIControlTools.parse(name, arguments).get()
    }

    private func error(_ name: String, _ arguments: [String: MCPJSON]) -> Bool {
        if case .failure = AIControlTools.parse(name, arguments) { return true }
        return false
    }

    func testParsesPointerTools() {
        XCTAssertEqual(parse("click", ["capture_id": "cap-1", "x": 10, "y": 20, "button": "right", "clicks": 2,
                                       "modifiers": ["Ctrl", "shift"]]),
                       .click(captureID: "cap-1", at: .init(x: 10, y: 20), button: .right, clicks: 2,
                              modifiers: ["ctrl", "shift"]))
        XCTAssertEqual(parse("drag", ["capture_id": "cap-2", "from_x": 1, "from_y": 2, "to_x": 3, "to_y": 4]),
                       .drag(captureID: "cap-2", from: .init(x: 1, y: 2), to: .init(x: 3, y: 4), button: .left))
        XCTAssertEqual(parse("scroll", ["capture_id": "cap-3", "x": 5, "y": 6, "down": -3]),
                       .scroll(captureID: "cap-3", at: .init(x: 5, y: 6), down: -3, right: 0))
        // Coordinates need a capture.
        XCTAssertTrue(error("click", ["x": 1, "y": 1]))
        XCTAssertTrue(error("click", ["capture_id": "nope", "x": 1, "y": 1]))
        XCTAssertTrue(error("click", ["capture_id": "cap-1", "x": 1, "y": 1, "clicks": 4]))
        XCTAssertTrue(error("click", ["capture_id": "cap-1", "x": 1, "y": 1, "modifiers": ["fn"]]))
        XCTAssertTrue(error("click", ["capture_id": "cap-1", "x": 1, "y": 1, "button": "back"]))
        XCTAssertTrue(error("scroll", ["capture_id": "cap-1", "x": 1, "y": 1]))
        XCTAssertTrue(error("scroll", ["capture_id": "cap-1", "x": 1, "y": 1, "down": 21]))
    }

    func testParsesKeyboardTools() {
        XCTAssertEqual(parse("type_text", ["session_id": "s1", "text": "你好 world"]),
                       .type(sessionID: "s1", text: "你好 world"))
        XCTAssertTrue(error("type_text", ["session_id": "s1", "text": "a\nb"]))
        XCTAssertTrue(error("type_text", ["session_id": "s1", "text": "a\tb"]))
        XCTAssertTrue(error("type_text", ["session_id": "s1", "text": ""]))
        XCTAssertTrue(error("type_text", ["session_id": "s1", "text": .string(String(repeating: "x", count: 2001))]))
        XCTAssertEqual(parse("press_keys", ["session_id": "s1", "keys": ["CTRL", "c"], "repeat": 2]),
                       .keys(sessionID: "s1", keys: ["ctrl", "c"], repeatCount: 2))
        XCTAssertTrue(error("press_keys", ["session_id": "s1", "keys": []]))
        XCTAssertTrue(error("press_keys", ["session_id": "s1", "keys": ["hyper"]]))
        XCTAssertTrue(error("press_keys", ["session_id": "s1", "keys": ["a", "b", "c", "d", "e", "f", "g"]]))
        XCTAssertTrue(error("press_keys", ["session_id": "s1", "keys": ["a"], "repeat": 21]))
        XCTAssertTrue(error("press_keys", ["keys": ["a"]]))
    }

    func testKeyMapUsesRDPScancodes() {
        let keys = AIControlTools.keys
        XCTAssertEqual(keys["a"], 0x1E)
        XCTAssertEqual(keys["q"], 0x10)
        XCTAssertEqual(keys["z"], 0x2C)
        XCTAssertEqual(keys["1"], 0x02)
        XCTAssertEqual(keys["0"], 0x0B)
        XCTAssertEqual(keys["f1"], 0x3B)
        XCTAssertEqual(keys["f12"], 0x58)
        XCTAssertEqual(keys["enter"], 0x1C)
        XCTAssertEqual(keys["win"], 0x15B)
        XCTAssertEqual(keys["cmd"], 0x15B)
        XCTAssertEqual(keys["delete"], 0x153)
        XCTAssertEqual(keys["up"], 0x148)
    }

    func testClickEventsHoldModifiersAroundEveryClick() {
        let request = AIControlTools.Request.click(captureID: "cap-1", at: .init(x: 0, y: 0), button: .left,
                                                   clicks: 2, modifiers: ["ctrl"])
        let events = AIControlTools.events(for: request, remote: [.init(x: 100, y: 200)])
        XCTAssertEqual(events.first, .move(x: 100, y: 200))
        XCTAssertEqual(events.filter { $0 == .button(.left, down: true, x: 100, y: 200) }.count, 2)
        XCTAssertEqual(events.filter { $0 == .button(.left, down: false, x: 100, y: 200) }.count, 2)
        let ctrlDown = events.firstIndex(of: .key(scancode: 0x1D, down: true))!
        let ctrlUp = events.firstIndex(of: .key(scancode: 0x1D, down: false))!
        let firstPress = events.firstIndex(of: .button(.left, down: true, x: 100, y: 200))!
        let lastRelease = events.lastIndex(of: .button(.left, down: false, x: 100, y: 200))!
        XCTAssertLessThan(ctrlDown, firstPress)
        XCTAssertGreaterThan(ctrlUp, lastRelease)
    }

    func testDragScrollAndKeyEvents() {
        let drag = AIControlTools.events(for: .drag(captureID: "cap-1", from: .init(x: 0, y: 0), to: .init(x: 0, y: 0),
                                                    button: .left),
                                         remote: [.init(x: 0, y: 0), .init(x: 120, y: 60)])
        XCTAssertEqual(drag.filter { if case .button = $0 { return true } else { return false } },
                       [.button(.left, down: true, x: 0, y: 0), .button(.left, down: false, x: 120, y: 60)])
        XCTAssertTrue(drag.contains(.move(x: 120, y: 60)))

        let scroll = AIControlTools.events(for: .scroll(captureID: "cap-1", at: .init(x: 0, y: 0), down: 3, right: -1),
                                           remote: [.init(x: 5, y: 5)])
        XCTAssertTrue(scroll.contains(.wheel(x: 5, y: 5, delta: -360, horizontal: false)))
        XCTAssertTrue(scroll.contains(.wheel(x: 5, y: 5, delta: -120, horizontal: true)))

        let keys = AIControlTools.events(for: .keys(sessionID: "s", keys: ["ctrl", "c"], repeatCount: 1), remote: [])
        XCTAssertEqual(keys, [.key(scancode: 0x1D, down: true), .key(scancode: 0x2E, down: true),
                              .wait(milliseconds: 30),
                              .key(scancode: 0x2E, down: false), .key(scancode: 0x1D, down: false)])
        XCTAssertGreaterThan(AIControlTools.expectedDuration([.text(String(repeating: "a", count: 1000))]),
                             .seconds(10))
    }

    func testInputEventsEncodeForTheEngine() throws {
        let command = EngineControlCommand.aiInput(grant: 7, layout: 3, events: [
            .move(x: 1, y: 2), .button(.right, down: true, x: 1, y: 2),
            .wheel(x: 1, y: 2, delta: -120, horizontal: false), .key(scancode: 0x15B, down: false),
            .text("é"), .wait(milliseconds: 40),
        ])
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(EngineControlRequest(id: 1, command: command))) as! [String: Any]
        XCTAssertEqual(object["grant"] as? Int, 7)
        XCTAssertEqual(object["layout"] as? Int, 3)
        let events = object["events"] as! [[String: Any]]
        XCTAssertEqual(events.map { $0["t"] as? String }, ["move", "button", "wheel", "key", "text", "wait"])
        XCTAssertEqual(events[1]["b"] as? String, "right")
        XCTAssertEqual(events[1]["down"] as? Bool, true)
        XCTAssertEqual(events[2]["delta"] as? Int, -120)
        XCTAssertEqual(events[2]["h"] as? Bool, false)
        XCTAssertEqual(events[3]["sc"] as? Int, 0x15B)
        XCTAssertEqual(events[4]["s"] as? String, "é")
        XCTAssertEqual(events[5]["ms"] as? Int, 40)
    }

    func testControlToolsAreListedWithOperationIDs() {
        let names = AIControlTools.tools.map(\.name)
        XCTAssertEqual(Set(names), AIControlTools.names)
        for tool in AIControlTools.tools {
            XCTAssertFalse(tool.readOnly)
            XCTAssertNotNil(tool.inputSchema["properties"]?["operation_id"], tool.name)
        }
    }
}
