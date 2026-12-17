import Foundation
import XCTest
@testable import SoleilCore

final class PublishedAppImportTests: XCTestCase {
    private let device = ConnectionProfile(host: "rd.example.test", username: "current-account")

    private func file(_ settings: String, address: String = "RD.EXAMPLE.TEST") -> RDPFile {
        let contents = "full address:s:\(address)\nremoteapplicationmode:i:1\n" + settings
        return RDPFile.parse(Data(contents.utf8))
    }

    func testImportsOnlyNameAndPublishedAliasForSameEndpoint() throws {
        let source = file(#"""
        remoteapplicationprogram:s:||notepad
        remoteapplicationname:s:记事本
        remoteapplicationcmdline:s:ignored
        alternate shell:s:ignored
        username:s:other-account
        gatewayhostname:s:other.example.test
        redirectclipboard:i:1
        password 51:b:0000
        """#)
        let app = try PublishedAppImport.app(from: source, for: device)
        XCTAssertEqual(app.name, "记事本")
        XCTAssertEqual(app.program, "||notepad")
        XCTAssertTrue(app.arguments.isEmpty)
        XCTAssertTrue(app.workingDirectory.isEmpty)
        XCTAssertNil(app.icon)
        XCTAssertEqual(device.username, "current-account")
        XCTAssertTrue(device.remoteApps.isEmpty)
    }

    func testChecksAddressPortAndType() throws {
        let app = "remoteapplicationprogram:s:||calc"
        for address in ["other.example.test", "rd.example.test:3390"] {
            XCTAssertThrowsError(try PublishedAppImport.app(from: file(app, address: address), for: device)) {
                XCTAssertEqual($0 as? PublishedAppImport.Failure, .differentEndpoint)
            }
        }
        XCTAssertThrowsError(try PublishedAppImport.app(from: file("server port:i:bad\n" + app), for: device)) {
            XCTAssertEqual($0 as? PublishedAppImport.Failure, .addressMissing)
        }
        var customPort = device
        customPort.port = 3390
        let matched = try PublishedAppImport.app(from: file("server port:i:3390\n" + app), for: customPort)
        XCTAssertEqual(matched.name, "calc")
    }

    func testRejectsPathsCommandInjectionAndDesktopProfiles() {
        for program in [#"C:\Windows\notepad.exe"#, "||", "||app,cmd:ignored", #"||app\payload"#] {
            XCTAssertThrowsError(try PublishedAppImport.app(
                from: file("remoteapplicationprogram:s:\(program)"), for: device))
        }
        for mode in ["0", "2"] {
            let desktop = RDPFile.parse(Data("""
                full address:s:rd.example.test
                remoteapplicationmode:i:\(mode)
                remoteapplicationprogram:s:||notepad
                """.utf8))
            XCTAssertThrowsError(try PublishedAppImport.app(from: desktop, for: device))
        }
    }

    func testManualStartListAcceptsOneOrManyAndKeepsOnlyDisplayFields() throws {
        let one = try ManualStartAppList.parse(#"{"Name":"应用","AppID":"vendor/app!App","Arguments":"discard"}"#)
        XCTAssertEqual(one, [StartApp(name: "应用", appID: "vendor/app!App")])
        let list = try ManualStartAppList.parse(#"""
            [{"Name":"Zulu","AppID":"app-z"},{"Name":"Alpha","AppID":"app-a"},
             {"Name":"duplicate","AppID":"APP-Z","Program":"discard"}]
            """#)
        XCTAssertEqual(list.map(\.name), ["Alpha", "Zulu"])
        XCTAssertTrue(list.allSatisfy { $0.program == nil && $0.arguments == nil && $0.workingDirectory == nil })
        XCTAssertEqual(try ManualStartAppList.parse("[]"), [])
    }

    func testManualStartListRejectsMalformedOversizedAndOversubscribedInput() throws {
        XCTAssertThrowsError(try ManualStartAppList.parse(#"{"Name":"Missing AppID"}"#)) {
            XCTAssertEqual($0 as? ManualStartAppList.Failure, .invalidJSON)
        }
        XCTAssertThrowsError(try ManualStartAppList.parse(#"{"Name":"first\nsecond","AppID":"app"}"#)) {
            XCTAssertEqual($0 as? ManualStartAppList.Failure, .invalidEntry)
        }
        XCTAssertThrowsError(try ManualStartAppList.parse(String(repeating: " ", count: 512 * 1024 + 1))) {
            XCTAssertEqual($0 as? ManualStartAppList.Failure, .tooLarge)
        }
        let row = #"{"Name":"app","AppID":"app"}"#
        let tooMany = "[" + Array(repeating: row, count: 1_001).joined(separator: ",") + "]"
        XCTAssertThrowsError(try ManualStartAppList.parse(tooMany)) {
            XCTAssertEqual($0 as? ManualStartAppList.Failure, .tooMany)
        }
    }
}
