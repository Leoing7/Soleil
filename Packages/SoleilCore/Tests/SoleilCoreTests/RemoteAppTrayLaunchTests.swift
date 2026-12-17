import XCTest
@testable import SoleilCore

final class RemoteAppTrayLaunchTests: XCTestCase {
    func testBundledRemoteAppEmitsOnlyTrayEnvironment() throws {
        let desktop = ["/v:server", "/f"]
        let arguments = try RemoteAppLaunch.arguments(desktop, app: RemoteApp(name: "Test", program: "notepad.exe"))
        XCTAssertEqual(arguments, ["/v:server", "/app:program:notepad.exe,name:Test"])
        XCTAssertEqual(RemoteAppTrayLaunch.environment(for: arguments, bundled: true, enabled: true, deviceName: "WORKPC"),
                       ["SOLEIL_RAIL_TRAY": "on", "SOLEIL_RAIL_DEVICE_NAME": "WORKPC"])
    }

    func testDisabledTrayOmitsDeviceNameAndDesktopAndExternalEnginesOmitTrayVariables() {
        let app = ["/app:program:notepad.exe"]
        XCTAssertEqual(RemoteAppTrayLaunch.environment(for: app, bundled: true, enabled: false, deviceName: "WORKPC"),
                       ["SOLEIL_RAIL_TRAY": "off"])
        for enabled in [true, false] {
            XCTAssertTrue(RemoteAppTrayLaunch.environment(for: ["/v:server"], bundled: true, enabled: enabled,
                                                          deviceName: "WORKPC").isEmpty)
            XCTAssertTrue(RemoteAppTrayLaunch.environment(for: app, bundled: false, enabled: enabled,
                                                          deviceName: "WORKPC").isEmpty)
        }
    }

    func testDeviceSymbolAndStableIdentifierAreOnlySentForEnabledBundledRemoteApps() {
        let app = ["/app:program:notepad.exe"]
        let id = UUID(uuidString: "EF19BC84-91C6-4689-8D94-CF8EE15F274F")!
        let enabled = RemoteAppTrayLaunch.environment(for: app, bundled: true, enabled: true,
                                                      deviceName: "WORKPC", deviceSymbol: "server.rack", deviceID: id)
        XCTAssertEqual(enabled["SOLEIL_RAIL_DEVICE_SYMBOL"], "server.rack")
        XCTAssertEqual(enabled["SOLEIL_RAIL_DEVICE_ID"], id.uuidString)
        let disabled = RemoteAppTrayLaunch.environment(for: app, bundled: true, enabled: false,
                                                       deviceName: "WORKPC", deviceSymbol: "server.rack", deviceID: id)
        XCTAssertEqual(disabled, ["SOLEIL_RAIL_TRAY": "off"])
        let malformed = RemoteAppTrayLaunch.environment(for: app, bundled: true, enabled: true,
                                                        deviceName: "WORKPC", deviceSymbol: "bad\nname", deviceID: nil)
        XCTAssertNil(malformed["SOLEIL_RAIL_DEVICE_SYMBOL"])
        XCTAssertNil(malformed["SOLEIL_RAIL_DEVICE_ID"])
    }

    func testDeviceNameIsBoundedAndSingleLine() {
        let app = ["/app:program:notepad.exe"]
        let name = " " + String(repeating: "远", count: 140)
        let result = RemoteAppTrayLaunch.environment(for: app, bundled: true, enabled: true,
                                                    deviceName: "\n\u{0}" + name)
        XCTAssertEqual(result["SOLEIL_RAIL_DEVICE_NAME"]?.count, 127)
    }
}
