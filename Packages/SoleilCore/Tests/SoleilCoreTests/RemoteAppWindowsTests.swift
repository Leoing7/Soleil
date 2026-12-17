import Foundation
import XCTest
@testable import SoleilCore

final class RemoteAppWindowsTests: XCTestCase {
    private func window(_ id: UInt32, owner: UInt32? = nil, app: String = "",
                        image: String = "", title: String = "Same title",
                        visible: Bool = true, reusedStartWindow: Bool = false) -> RemoteAppWindow {
        .init(id: id, owner: owner, appID: app, imageName: image, title: title, visible: visible,
              reusedStartWindow: reusedStartWindow)
    }

    func testGroupsUseOwnerBeforeIdentityAndIgnoreTitle() {
        let notepad = RemoteApp(name: "记事本", program: "C:\\Windows\\notepad.exe")
        var windows = RemoteAppWindows()
        windows.update(window(1, app: "C:\\Windows\\NOTEPAD.EXE", image: "another.exe"))
        windows.update(window(2, owner: 1, app: "dialog.exe"))
        windows.update(window(3, image: "C:\\Windows\\System32\\charmap.exe"))
        windows.update(window(4))
        windows.update(window(5, visible: false))
        let groups = windows.groups(deviceName: "WORKPC", programs: [notepad])
        XCTAssertEqual(groups.map(\.key), ["app:c:\\windows\\notepad.exe", "device",
                                           "image:c:\\windows\\system32\\charmap.exe"])
        XCTAssertEqual(groups[0].name, "记事本")
        XCTAssertEqual(groups[0].programID, notepad.id)
        XCTAssertEqual(groups[0].windows.map(\.id), [1, 2])
        XCTAssertEqual(groups[1].windows.map(\.id), [4])
        XCTAssertEqual(groups[2].name, "charmap.exe")
        windows.update(window(1, app: "C:\\Windows\\NOTEPAD.EXE", title: "Changed"))
        let profile = UUID()
        XCTAssertEqual(windows.groups(deviceName: "", programs: [notepad]).first?.bundleIdentifier(for: profile),
                       groups[0].bundleIdentifier(for: profile))
        XCTAssertNotEqual(groups[0].bundleIdentifier(for: profile), groups[0].bundleIdentifier(for: UUID()))
    }

    func testOwnerCyclesAndMissingOwnerUseDeviceGroup() {
        var windows = RemoteAppWindows()
        windows.update(window(1, owner: 2, app: "a"))
        windows.update(window(2, owner: 1, app: "b"))
        windows.update(window(3, owner: 4, app: "c"))
        XCTAssertEqual(windows.groups(deviceName: "WORKPC", programs: []).map(\.key), ["device"])
        windows.update(window(4, app: "d", visible: false))
        XCTAssertEqual(windows.groups(deviceName: "WORKPC", programs: []).map(\.key), ["app:d", "device"])
        windows.remove(4)
        XCTAssertEqual(windows.groups(deviceName: "WORKPC", programs: []).map(\.key), ["device"])
    }

    func testPackagedAppUsesAUMIDAndUnrelatedProgramDoesNotMatch() {
        let chat = RemoteApp(name: "Chat", program: "explorer.exe", arguments: #"shell:AppsFolder\Pub.Chat_xyz!App"#)
        XCTAssertTrue(RemoteAppWindows.matches(chat, window: window(1, app: "pub.chat_XYZ!App")))
        XCTAssertFalse(RemoteAppWindows.matches(chat, window: window(2, app: "explorer.exe")))
    }

    func testWindows11NotepadIsAttributedToTheConfiguredSystemLauncher() {
        var windows = RemoteAppWindows()
        windows.update(window(1, app: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"))
        let notepad = RemoteApp(name: "记事本", program: #"C:\Windows\System32\notepad.exe"#)
        let group = windows.groups(deviceName: "WORKPC", programs: [notepad]).first
        XCTAssertEqual(group?.name, "记事本")
        XCTAssertEqual(group?.programID, notepad.id)
    }

    func testReusedStartWindowCanActivateBeforeItsFirstFrame() {
        let charmap = RemoteApp(name: "字符映射表", program: #"C:\Windows\System32\charmap.exe"#)
        let notepad = RemoteApp(name: "记事本", program: "notepad.exe")
        let prefix = FreeRDPEventParser.prefix + " "
        let placeholder = window(0x00220b54, app: "charmap.exe")
        let actualWindowID: UInt32 = 0x00490eae
        var windows = RemoteAppWindows()
        windows.update(window(placeholder.id, app: placeholder.appID, visible: false))
        XCTAssertNil(windows.activationWindow(for: charmap))

        let event = #"{"type":"rail-window","id":\#(actualWindowID),"owner":0,"appID":"CHARMAP.EXE","image":"","title":"","#
            + #""visible":false,"reusedStartWindow":true}"#
        guard case let .railWindow(reusedWindow) = FreeRDPEventParser.parse(prefix + event) else {
            return XCTFail("Expected the reused start window")
        }
        windows.update(reusedWindow)
        XCTAssertEqual(windows.activationWindow(for: charmap), reusedWindow)
        XCTAssertNil(windows.activationWindow(for: notepad))
        XCTAssertTrue(windows.groups(deviceName: "WORKPC", programs: [charmap]).isEmpty)
        XCTAssertTrue(windows.visibleRootIDs.isEmpty)

        windows.update(placeholder)
        XCTAssertEqual(windows.activationWindow(for: charmap)?.id, actualWindowID)

        windows.update(window(actualWindowID, app: "charmap.exe"))
        XCTAssertEqual(windows.activationWindow(for: charmap)?.id, placeholder.id)
        windows.update(window(actualWindowID, app: "charmap.exe", reusedStartWindow: true))
        XCTAssertEqual(windows.activationWindow(for: charmap)?.id, actualWindowID)

        windows.remove(actualWindowID)
        XCTAssertEqual(windows.activationWindow(for: charmap)?.id, placeholder.id)
        windows.remove(placeholder.id)
        XCTAssertNil(windows.activationWindow(for: charmap))
    }

    func testEventParserChecksIdentifiersAndPixelBounds() {
        let prefix = FreeRDPEventParser.prefix + " "
        XCTAssertEqual(FreeRDPEventParser.parse(prefix + #"{"type":"rail-window","id":3,"owner":0,"appID":"a","image":"b","title":"标题","visible":true}"#),
                       .railWindow(window(3, app: "a", image: "b", title: "标题")))
        XCTAssertNil(FreeRDPEventParser.parse(prefix + #"{"type":"rail-window-closed","id":4294967296}"#))
        XCTAssertEqual(FreeRDPEventParser.parse(prefix + #"{"type":"rail-window-closed","id":3}"#), .railWindowClosed(id: 3))
        guard case let .railWindowIcon(id, icon) = FreeRDPEventParser.parse(prefix + #"{"type":"rail-window-icon","id":3,"width":1,"height":1,"bgra":"23456789"}"#)
        else { return XCTFail("Expected one BGRA pixel") }
        XCTAssertEqual(id, 3)
        XCTAssertEqual(icon.bgra, Data([0x23, 0x45, 0x67, 0x89]))
        XCTAssertNil(FreeRDPEventParser.parse(prefix + #"{"type":"rail-window-icon","id":3,"width":65,"height":1,"bgra":"23456789"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(prefix + #"{"type":"rail-window-icon","id":3,"width":1,"height":1,"bgra":"zzzzzzzz"}"#))
    }
}
