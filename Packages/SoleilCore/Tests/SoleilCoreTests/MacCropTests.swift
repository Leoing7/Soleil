import XCTest
@testable import SoleilCore

final class MacCropTests: XCTestCase {
    func testBundleIdentifiers() {
        for good in ["com.apple.TextEdit", "com.microsoft.VSCode", "io.github.clash-verge-rev.clash-verge-rev", "a"] {
            XCTAssertTrue(MacAppCatalog.isBundleID(good), good)
        }
        for bad in ["", ".com.a", "-x", "com..a", "com.a b", "com.a;rm", "com.a'b", "com/a", "com.a\\b", "中文.app",
                    String(repeating: "a", count: 256)] {
            XCTAssertFalse(MacAppCatalog.isBundleID(bad), bad)
        }
        XCTAssertEqual(MacAppCatalog.openScript("com.apple.TextEdit")?.source, "exec /usr/bin/open -b com.apple.TextEdit")
        XCTAssertNil(MacAppCatalog.openScript("a;b"))
    }

    func testScriptsStayInsideSingleQuotes() throws {
        let track = try XCTUnwrap(MacWindows.trackScript(bundleIDs: ["com.apple.TextEdit", "com.apple.Safari"]))
        XCTAssertNil(MacWindows.trackScript(bundleIDs: []))
        XCTAssertNil(MacWindows.trackScript(bundleIDs: ["com.apple.TextEdit", "x y"]))
        for script in [track, MacAppCatalog.listScript] {
            XCTAssertEqual(script.shell, .posix)
            // `RemoteScript.command` single-quotes the source; fish reads \\ and \' inside them.
            XCTAssertFalse(script.source.contains("'"))
            XCTAssertFalse(script.source.contains("\\"))
            let lines = script.source.components(separatedBy: "\n")
            XCTAssertTrue(lines[0].hasPrefix("/usr/bin/osascript -l JavaScript - "))
            XCTAssertTrue(lines[0].hasSuffix(#"<<"SOLEIL_JXA""#))
            XCTAssertEqual(lines.last, "SOLEIL_JXA")
        }
        XCTAssertTrue(track.source.hasPrefix(#"/usr/bin/osascript -l JavaScript - com.apple.TextEdit com.apple.Safari <<"#))
    }

    func testCatalogParse() {
        let icon = Data([0x89, 0x50, 0x4E, 0x47])
        let text = """
        SOLEIL-MACAPPS-V1
        app\t文本编辑\tcom.apple.TextEdit\t/System/Applications/TextEdit.app\t\(icon.base64EncodedString())
        app\tSafari\tcom.apple.Safari\t/Applications/Safari.app\t
        app\tBad\tbad id\t/Applications/Bad.app\t
        app\tSafari again\tCOM.APPLE.SAFARI\t/Applications/Safari 2.app\t
        SOLEIL-MACAPPS-END
        """
        let apps = MacAppCatalog.parse(text)
        // Sorted by name in the user's locale; the duplicate and the bad identifier are left out.
        XCTAssertEqual(Set(apps?.map(\.bundleID) ?? []), ["com.apple.Safari", "com.apple.TextEdit"])
        let textEdit = apps?.first { $0.bundleID == "com.apple.TextEdit" }
        XCTAssertEqual(textEdit?.icon, icon)
        XCTAssertEqual(textEdit?.name, "文本编辑")
        XCTAssertNil(apps?.first { $0.bundleID == "com.apple.Safari" }?.icon)
        XCTAssertNil(MacAppCatalog.parse("SOLEIL-MACAPPS-V1\napp\ta\tb\tc\t\n"))
    }

    func testSnapshotToDesktopPixels() throws {
        let line = """
        {"running":[true],"front":0,"displays":[{"id":1,"x":0,"y":0,"w":1512,"h":945,"pw":3024,"ph":1890},\
        {"id":2,"x":1512,"y":0,"w":1920,"h":1080,"pw":1920,"ph":1080}],\
        "windows":[{"id":7,"app":0,"layer":101,"x":100,"y":200,"w":200,"h":300},\
        {"id":5,"app":0,"layer":0,"x":-50,"y":30,"w":600,"h":400},\
        {"id":6,"app":0,"layer":0,"x":1600,"y":30,"w":600,"h":400},\
        {"id":5,"app":0,"layer":0,"x":0,"y":0,"w":10,"h":10}]}
        """
        let snapshot = try XCTUnwrap(MacWindows.parse(line: line))
        XCTAssertEqual(snapshot.front, 0)
        // The desktop is the 3024x1890 pixel display: 2 pixels per point.
        let crop = MacWindows.cropWindows(snapshot, desktopWidth: 3024, desktopHeight: 1890)
        XCTAssertEqual(crop, [
            CropWindow(id: 7, x: 200, y: 400, w: 400, h: 600, popup: true),
            CropWindow(id: 5, x: 0, y: 60, w: 1100, h: 800, popup: false),
        ])
        // No display of that size: the main display, scaled.
        let other = MacWindows.cropWindows(snapshot, desktopWidth: 1512, desktopHeight: 945)
        XCTAssertEqual(other.first, CropWindow(id: 7, x: 100, y: 200, w: 200, h: 300, popup: true))
        XCTAssertEqual(MacWindows.display(in: snapshot, desktopWidth: 1920, desktopHeight: 1080)?.id, 2)
        XCTAssertNil(MacWindows.parse(line: "{}"))
    }

    func testCropLaunch() {
        let launch = CropLaunch(visibleX: 0, visibleY: 38, visibleWidth: 1512, visibleHeight: 911.5,
                                pixelsPerPoint: 2)
        XCTAssertEqual(launch.desktopWidth, 3024)
        XCTAssertEqual(launch.desktopHeight, 1822)
        XCTAssertEqual(launch.placement, CropPlacement(x: 0, y: 38, scale: 0.5))
        let args = launch.arguments(["/v:h", "/f", "/size:100x100", "/smart-sizing:1x1", "+dynamic-resolution",
                                     "/gfx:AVC420"])
        XCTAssertEqual(args, ["/v:h", "/gfx:AVC420", "/size:3024x1822", "-dynamic-resolution"])
        let standard = CropLaunch(visibleX: 10, visibleY: 25, visibleWidth: 1919, visibleHeight: 1000,
                                  pixelsPerPoint: 1)
        XCTAssertEqual(standard.desktopWidth, 1918)
        XCTAssertEqual(standard.placement.scale, 1)
    }

    func testCropWireFormatAndFocusEvent() throws {
        let command = EngineControlCommand.cropWindows(placement: CropPlacement(x: 0, y: 38, scale: 0.5),
                                                       title: "文本编辑",
                                                       windows: [CropWindow(id: 5, x: 1, y: 2, w: 3, h: 4, popup: false)])
        let data = try JSONEncoder().encode(EngineControlRequest(id: 3, command: command))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["cmd"] as? String, "crop-windows")
        XCTAssertEqual(json["scale"] as? Double, 0.5)
        XCTAssertEqual(json["y"] as? Double, 38)
        XCTAssertEqual(json["title"] as? String, "文本编辑")
        let windows = try XCTUnwrap(json["windows"] as? [[String: Any]])
        XCTAssertEqual(windows.first?["id"] as? Int, 5)
        XCTAssertEqual(windows.first?["popup"] as? Bool, false)

        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"crop-focus","id":12023}"#),
                       .cropFocus(window: 12023))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"crop-focus","id":0}"#))
    }

    func testMacAppsSurviveTheProfile() throws {
        var profile = ConnectionProfile(name: "Mac", host: "mac.local")
        profile.macApps = [MacApp(name: "文本编辑", bundleID: "com.apple.TextEdit", icon: Data([1]))]
        let decoded = try JSONDecoder().decode(ConnectionProfile.self, from: JSONEncoder().encode(profile))
        XCTAssertEqual(decoded.macApps, profile.macApps)
        let legacy = try JSONDecoder().decode(ConnectionProfile.self,
                                              from: Data(#"{"id":"\#(UUID().uuidString)","name":"x"}"#.utf8))
        XCTAssertEqual(legacy.macApps, [])
    }

    func testLineStreamDeliversLines() async throws {
        // A stand-in for ssh: prints its last argument's lines, then exits.
        let fake = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-fake-ssh-\(UUID().uuidString)")
        try "#!/bin/sh\nprintf 'one\\ntwo\\n'\nexit 3\n".write(to: fake, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fake.path)
        addTeardownBlock { try? FileManager.default.removeItem(at: fake) }
        let stream = try RemoteLineStream(.posix("true"), overControlSocket: "/tmp/none", host: "h",
                                          executableURL: fake)
        var lines: [String] = []
        for await line in stream.lines { lines.append(line) }
        XCTAssertEqual(lines, ["one", "two"])
        let end = await withCheckedContinuation { continuation in stream.onEnd { continuation.resume(returning: $0) } }
        XCTAssertEqual(end, .exited(3))
    }
}
