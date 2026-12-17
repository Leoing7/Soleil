import XCTest
@testable import SoleilCore

final class RemoteAppLaunchTests: XCTestCase {
    func testAppArgumentLeavesOutEmptyParts() throws {
        let notepad = RemoteApp(name: " 记事本 ", program: #" C:\Windows\notepad.exe "#)
        XCTAssertEqual(try notepad.engineArgument(), #"/app:program:C:\Windows\notepad.exe,name:记事本"#)

        let full = RemoteApp(name: "", program: #"C:\Tools\app.exe"#, arguments: "/safe -x",
                             workingDirectory: #"C:\Tools"#)
        XCTAssertEqual(full.displayName, "app")
        XCTAssertEqual(try full.engineArgument(),
                       #"/app:program:C:\Tools\app.exe,name:app,cmd:/safe -x,workdir:C:\Tools"#)
        XCTAssertEqual(RemoteApp(name: "", program: "||Excel").displayName, "Excel")
    }

    func testRefusesWhatFreeRDPWouldSplitOrUnquote() {
        func error(_ app: RemoteApp) -> RemoteAppError? {
            do throws(RemoteAppError) {
                try app.validate()
                return nil
            } catch {
                return error
            }
        }
        XCTAssertEqual(error(RemoteApp(name: "x", program: "  ")), .emptyProgram)
        XCTAssertEqual(error(RemoteApp(name: "a,b", program: "c.exe")), .unsafeCharacter(field: .name))
        XCTAssertEqual(error(RemoteApp(name: "x", program: #""C:\a b\c.exe""#)), .unsafeCharacter(field: .program))
        XCTAssertEqual(error(RemoteApp(name: "x", program: "c.exe", arguments: "it's")),
                       .unsafeCharacter(field: .arguments))
        XCTAssertEqual(error(RemoteApp(name: "x", program: "c.exe", arguments: "a\nb")),
                       .unsafeCharacter(field: .arguments))
        XCTAssertEqual(error(RemoteApp(name: "x", program: "c.exe", workingDirectory: #"C:\Tools\"#)),
                       .unsafeCharacter(field: .workingDirectory))
        XCTAssertEqual(error(RemoteApp(name: "x", program: "c.exe", arguments: "a\u{7F}")),
                       .unsafeCharacter(field: .arguments))
        XCTAssertEqual(error(RemoteApp(name: "x", program: String(repeating: "a", count: 260))),
                       .tooLong(field: .program))
        XCTAssertNil(error(RemoteApp(name: "x", program: "c.exe", arguments: String(repeating: "a", count: 7999))))
    }

    func testRemoteAppLaunchDropsDesktopWindowOptions() throws {
        let desktop = ["/v:host:3389", "/u:leo", "/p:********", "/t:Office", "/f", "/size:2880x1800",
                       "/smart-sizing:1440x900", "-dynamic-resolution", "/gfx"]
        let app = RemoteApp(name: "记事本", program: "notepad.exe")
        XCTAssertEqual(try RemoteAppLaunch.arguments(desktop, app: app),
                       ["/v:host:3389", "/u:leo", "/p:********", "/t:Office", "/size:2880x1800",
                        "-dynamic-resolution", "/gfx", "/app:program:notepad.exe,name:记事本"])
    }

    func testRailExecWireFormat() throws {
        let app = RemoteApp(name: "终端", program: " wt.exe ", arguments: "-p PowerShell")
        let data = try JSONEncoder().encode(EngineControlRequest(id: 3, command: try app.executeCommand()))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["cmd"] as? String, "rail-exec")
        XCTAssertEqual(json["program"] as? String, "wt.exe")
        XCTAssertEqual(json["args"] as? String, "-p PowerShell")
        XCTAssertEqual(json["workdir"] as? String, "")
        XCTAssertEqual(json["id"] as? Int, 3)
    }
}

final class RemoteAppEventTests: XCTestCase {
    func testParsesRemoteAppFailure() {
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"rail-exec-failed","result":3,"first":true}"#),
                       .remoteAppFailed(result: 3, first: true))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"rail-exec-failed","result":5}"#),
                       .remoteAppFailed(result: 5, first: false))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"rail-exec-failed"}"#))
    }
}
