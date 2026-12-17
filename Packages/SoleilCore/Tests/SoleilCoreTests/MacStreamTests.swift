import XCTest
@testable import SoleilCore

final class MacStreamTests: XCTestCase {
    private func frame(_ type: UInt8, _ payload: [UInt8]) -> Data {
        let length = UInt32(payload.count)
        return Data([0x4C, 0x52, type, UInt8(length >> 24), UInt8(length >> 16 & 0xFF), UInt8(length >> 8 & 0xFF),
                     UInt8(length & 0xFF)] + payload)
    }

    func testParserSplitsFramesAcrossChunks() throws {
        let meta = Array(#"{"windows":[{"h":380,"id":7,"layer":0,"radius":15.4,"scale":2,"title":"文稿","w":600,"x":10,"y":40}]}"#.utf8)
        let sets: [UInt8] = [0, 0, 0, 7, 0, 2, 0, 3, 0x67, 0x64, 0x00, 0, 2, 0x68, 0xEE]
        let picture: [UInt8] = [0, 0, 1, 2, 1, 0, 0, 0, 0, 0, 0, 0x01, 0x02, 0, 0, 0, 2, 0x65, 0x88]
        let stream = frame(1, meta) + frame(2, sets) + frame(3, picture) + frame(9, [1, 2])
        var parser = MacStreamParser()
        var frames: [MacStreamFrame] = []
        for byte in stream { frames += try parser.feed(Data([byte])) }
        XCTAssertEqual(frames, [
            .meta(MacStreamMeta(windows: [MacStreamWindow(id: 7, x: 10, y: 40, w: 600, h: 380, scale: 2, title: "文稿",
                                                          radius: 15.4)])),
            .parameterSets(window: 7, [Data([0x67, 0x64, 0x00]), Data([0x68, 0xEE])]),
            .picture(window: 0x0102, key: true, time: 0x0102, data: Data([0, 0, 0, 2, 0x65, 0x88])),
        ])
        var whole = MacStreamParser()
        XCTAssertEqual(try whole.feed(stream), frames)
    }

    func testParserRefusesGarbage() {
        var parser = MacStreamParser()
        XCTAssertThrowsError(try parser.feed(Data("hello world".utf8))) {
            XCTAssertEqual($0 as? MacStreamParser.Failure, .badMagic)
        }
        var large = MacStreamParser()
        XCTAssertThrowsError(try large.feed(Data([0x4C, 0x52, 3, 0x7F, 0xFF, 0xFF, 0xFF]))) {
            XCTAssertEqual($0 as? MacStreamParser.Failure, .tooLarge)
        }
        // Truncated parameter sets and pictures are skipped, not trusted.
        XCTAssertNil(MacStreamParser.frame(type: 2, payload: Data([0, 0, 0, 1, 0, 2, 0, 9, 1])))
        XCTAssertNil(MacStreamParser.frame(type: 3, payload: Data([0, 0, 0, 1, 1, 0, 0])))
        XCTAssertEqual(MacStreamParser.frame(type: 1, payload: Data(#"{"closed":true,"quit":true}"#.utf8)),
                       .meta(MacStreamMeta(closed: true, quit: true)))
        XCTAssertEqual(MacStreamParser.frame(type: 1, payload: Data(#"{"display":{"h":1019,"w":1710,"x":0,"y":30}}"#.utf8)),
                       .meta(MacStreamMeta(display: MacStreamRect(x: 0, y: 30, w: 1710, h: 1019))))
    }

    func testInputLines() throws {
        func object(_ input: MacStreamInput) throws -> [String: Any] {
            let line = input.line
            XCTAssertEqual(line.last, 0x0A)
            XCTAssertEqual(line.filter { $0 == 0x0A }.count, 1)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: line) as? [String: Any])
        }
        let mouse = try object(.mouse(.down, button: 1, x: 10.04, y: 20.96, clicks: 2, flags: 0x100000, window: 42))
        XCTAssertEqual(mouse["t"] as? String, "m")
        XCTAssertEqual(mouse["k"] as? String, "down")
        XCTAssertEqual(mouse["b"] as? Int, 1)
        XCTAssertEqual(mouse["x"] as? Double, 10)
        XCTAssertEqual(mouse["y"] as? Double, 21)
        XCTAssertEqual(mouse["c"] as? Int, 2)
        XCTAssertEqual(mouse["f"] as? Int, 0x100000)
        XCTAssertEqual(mouse["w"] as? Int, 42)
        XCTAssertNil(try object(.mouse(.move, button: 0, x: 1, y: 1, clicks: 0, flags: 0, window: nil))["w"])
        let key = try object(.key(code: 36, down: false, flags: 0))
        XCTAssertEqual(key["c"] as? Int, 36)
        XCTAssertEqual(key["d"] as? Int, 0)
        let text = try object(.text("你好\n\"x\""))
        XCTAssertEqual(text["s"] as? String, "你好\n\"x\"")
        let scroll = try object(.scroll(x: 1, y: 2, dx: .nan, dy: -3.25, pixels: true))
        XCTAssertEqual(scroll["dx"] as? Double, 0)
        XCTAssertEqual(scroll["p"] as? Int, 1)
        XCTAssertEqual(try object(.keyFrame(window: 3))["w"] as? Int, 3)
        XCTAssertEqual(try object(.focus(window: 5))["t"] as? String, "focus")
        let place = try object(.place(window: 5, x: 12, y: 30, width: 800, height: 600))
        XCTAssertEqual(place["width"] as? Double, 800)
        XCTAssertEqual(place["y"] as? Double, 30)
        XCTAssertNil(try object(.place(window: 5, x: 12, y: 30, width: nil, height: nil))["width"])
        XCTAssertEqual(try object(.restore(window: 9))["t"] as? String, "restore")
        let button = try object(.button(window: 9, .close))
        XCTAssertEqual(button["t"] as? String, "btn")
        XCTAssertEqual(button["k"] as? String, "close")
    }

    func testWindowButtonsDecode() throws {
        let meta = #"{"windows":[{"buttons":[{"h":16,"k":"close","on":true,"w":16,"x":8,"y":8},{"h":16,"k":"zoom","on":false,"w":16,"x":54,"y":8}],"h":420,"id":3,"layer":0,"w":600,"x":40,"y":120},{"content":{"h":268,"w":152,"x":76,"y":-0.5},"h":420,"id":4,"layer":101,"radius":12,"w":303,"x":139,"y":153}]}"#
        let frame = MacStreamParser.frame(type: 1, payload: Data(meta.utf8))
        guard case .meta(let decoded) = frame else { return XCTFail("no meta") }
        XCTAssertEqual(decoded.windows?.first?.buttons, [MacStreamButton(k: .close, x: 8, y: 8, w: 16, h: 16),
                                                         MacStreamButton(k: .zoom, x: 54, y: 8, w: 16, h: 16, on: false)])
        XCTAssertNil(decoded.windows?.first?.content)
        XCTAssertEqual(decoded.windows?.last?.content, MacStreamRect(x: 76, y: -0.5, w: 152, h: 268))
    }

    func testLayoutMapsScreenTopLeftOnTopLeft() {
        // The Mac's usable area starts below its 30-point menu bar; this one's below a 37-point notch bar.
        let layout = MacStreamLayout(remote: MacStreamRect(x: 0, y: 30, w: 1710, h: 1019), localLeft: 0, localTop: 919)
        let window = MacStreamRect(x: 100, y: 130, w: 800, h: 600)
        let local = layout.localFrame(window)
        XCTAssertEqual(local.x, 100)
        XCTAssertEqual(local.y, 919 - 100 - 600)
        XCTAssertEqual(layout.remoteFrame(x: local.x, y: local.y, w: local.w, h: local.h), window)
        let point = layout.remotePoint(x: 150, y: 919 - 110)
        XCTAssertEqual(point.x, 150)
        XCTAssertEqual(point.y, 140)
        let fitted = MacStreamLayout.fitted(MacStreamRect(x: 1500, y: 20, w: 2000, h: 500),
                                            inside: MacStreamRect(x: 0, y: 30, w: 1470, h: 880))
        XCTAssertEqual(fitted, MacStreamRect(x: 0, y: 30, w: 1470, h: 500))
    }

    func testSmallWindowsInsideOthersAreAttached() {
        let main = MacStreamWindow(id: 1, x: 26, y: 123, w: 1168, h: 816)
        let buttons = MacStreamWindow(id: 2, x: 36, y: 133, w: 66, h: 20)
        let sheet = MacStreamWindow(id: 3, x: 300, y: 150, w: 500, h: 300)
        let menu = MacStreamWindow(id: 4, x: 40, y: 140, w: 200, h: 300, layer: 101)
        let other = MacStreamWindow(id: 5, x: 1000, y: 500, w: 600, h: 400)
        let hidden = MacStreamWindow(id: 6, x: 30, y: 130, w: 100, h: 100, min: true)
        XCTAssertEqual(MacStreamLayout.attachments([buttons, sheet, menu, main, other, hidden]), [2: 1, 3: 1])
        // Same size windows on top of each other stay windows of their own.
        let twin = MacStreamWindow(id: 7, x: 26, y: 123, w: 1168, h: 816)
        XCTAssertEqual(MacStreamLayout.attachments([twin, main]), [:])
    }

    func testScriptsStayInsideSingleQuotes() throws {
        let stream = try XCTUnwrap(MacAgent.streamScript(bundleID: "com.apple.TextEdit", fps: 500, kbps: 1))
        XCTAssertNil(MacAgent.streamScript(bundleID: "com.a;rm -rf ~"))
        XCTAssertTrue(stream.source.contains("--args stream --watch $$ --fps 120 --kbps 300 com.apple.TextEdit"))
        for script in [stream, MacAgent.installScript, MacAgent.versionScript, MacAgent.statusScript,
                       MacAgent.authorizeScript] {
            XCTAssertEqual(script.shell, .posix)
            XCTAssertFalse(script.source.contains("'"))
            XCTAssertFalse(script.source.contains("\\"))
        }
        XCTAssertTrue(MacAgent.statusScript.source.contains("--args status"))
        XCTAssertTrue(MacAgent.authorizeScript.source.contains("--args authorize"))
        // The agent ends with the ssh shell and is never left behind by an install.
        XCTAssertTrue(stream.source.contains("exit \(MacAgent.missingStatus)"))
        XCTAssertTrue(MacAgent.installScript.source.contains("/usr/bin/tar -xf - -C"))
    }

    func testStatus() {
        let output = Data("noise\n{\"agent\":1,\"screen\":true,\"trusted\":false,\"version\":\"abc\"}\n".utf8)
        XCTAssertEqual(MacAgent.Status.parse(output), MacAgent.Status(version: "abc", trusted: false, screen: true))
        XCTAssertNil(MacAgent.Status.parse(Data("{}".utf8)))
    }
}
