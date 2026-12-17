import Foundation
import XCTest
@testable import SoleilCore

/// A launcher (WPS's ksolaunch.exe) whose window belongs to another process.
final class RemoteAppHandOffTests: XCTestCase {
    private let wps = RemoteApp(name: "WPS Office", program: #"C:\Users\x\AppData\Local\Kingsoft\WPS Office\ksolaunch.exe"#)
    private let notepad = RemoteApp(name: "记事本", program: #"C:\Windows\notepad.exe"#)

    private func window(_ id: UInt32, app: String, owner: UInt32? = nil, visible: Bool = true) -> RemoteAppWindow {
        .init(id: id, owner: owner, appID: app, imageName: "", title: "", visible: visible)
    }

    func testTheOneNewAppIDIsTheHandOff() {
        var windows = RemoteAppWindows()
        windows.update(window(1, app: #"C:\Windows\notepad.exe"#))
        let baseline = windows.visibleRootIDs
        windows.update(window(2, app: "Kingsoft.Office.KPrometheus"))
        windows.update(window(3, app: "Kingsoft.Office.KPrometheus"))
        windows.update(window(4, app: "", owner: nil))
        windows.update(window(5, app: "other.exe", owner: 2))
        XCTAssertEqual(windows.handedOffAppID(for: wps, programs: [notepad, wps], since: baseline),
                       "kingsoft.office.kprometheus")
    }

    func testUnclearLaunchesTeachNothing() {
        var windows = RemoteAppWindows()
        XCTAssertNil(windows.handedOffAppID(for: wps, programs: [wps], since: []))

        windows.update(window(1, app: "Kingsoft.Office.KPrometheus"))
        windows.update(window(2, app: "Some.Other.App"))
        XCTAssertNil(windows.handedOffAppID(for: wps, programs: [wps], since: []), "two new App IDs")

        windows = RemoteAppWindows()
        windows.update(window(1, app: "Microsoft.Windows.ShellExperienceHost_cw5n1h2txyewy!App"))
        XCTAssertNil(windows.handedOffAppID(for: wps, programs: [wps], since: []), "the shell")

        windows = RemoteAppWindows()
        windows.update(window(1, app: #"C:\WINDOWS\notepad.exe"#))
        XCTAssertNil(windows.handedOffAppID(for: wps, programs: [notepad, wps], since: []), "another program's")

        windows = RemoteAppWindows()
        windows.update(window(1, app: "Kingsoft.Office.KPrometheus", visible: false))
        XCTAssertNil(windows.handedOffAppID(for: wps, programs: [wps], since: []), "not on screen")
    }

    func testALearnedAppIDGroupsNamesAndFindsTheProgram() {
        var learned = wps
        XCTAssertTrue(learned.rememberWindowAppID(" Kingsoft.Office.KPrometheus "))
        XCTAssertFalse(learned.rememberWindowAppID("kingsoft.office.kprometheus"))
        XCTAssertEqual(learned.name, "WPS Office")

        var windows = RemoteAppWindows()
        windows.update(window(1, app: "Kingsoft.Office.KPrometheus"))
        let group = windows.groups(deviceName: "WORKPC", programs: [learned]).first
        XCTAssertEqual(group?.name, "WPS Office")
        XCTAssertEqual(group?.programID, wps.id)
        XCTAssertEqual(windows.groups(deviceName: "WORKPC", programs: [wps]).first?.name, "Kingsoft.Office.KPrometheus")
        XCTAssertNil(windows.handedOffAppID(for: learned, programs: [learned], since: []), "already known")
    }

    func testLearnedAppIDsAreCapped() {
        var app = wps
        for index in 0..<(RemoteApp.maxWindowAppIDs + 2) { app.rememberWindowAppID("App.\(index)") }
        XCTAssertEqual(app.windowAppIDs.count, RemoteApp.maxWindowAppIDs)
        XCTAssertEqual(app.windowAppIDs.last, "app.\(RemoteApp.maxWindowAppIDs + 1)")
        XCTAssertEqual(app.windowAppIDs.first, "app.2")
    }

    func testOldDataDecodesAndUnlearnedAppsEncodeAsBefore() throws {
        let old = Data(#"{"id":"6B1E0D8A-4B39-4D7B-9C61-2A8D0E7F1C11","name":"WPS","program":"ksolaunch.exe","arguments":"","workingDirectory":""}"#.utf8)
        let decoded = try JSONDecoder().decode(RemoteApp.self, from: old)
        XCTAssertEqual(decoded.windowAppIDs, [])

        let plain = String(decoding: try JSONEncoder().encode(decoded), as: UTF8.self)
        XCTAssertFalse(plain.contains("windowAppIDs"))

        var learned = decoded
        learned.rememberWindowAppID("Kingsoft.Office.KPrometheus")
        let again = try JSONDecoder().decode(RemoteApp.self, from: JSONEncoder().encode(learned))
        XCTAssertEqual(again, learned)
        XCTAssertEqual(again.windowAppIDs, ["kingsoft.office.kprometheus"])
    }
}
