import XCTest
@testable import SoleilCore

final class RemoteAppHostTests: XCTestCase {
    func testAllowListReadingAndBackup() throws {
        let text = "#< CLIXML\nSOLEIL-RAIL-V1\nadmin\t1\nkey\t1\nvalue\t-\n"
        let reading = try XCTUnwrap(RemoteAppAllowList.parseReading(text))
        XCTAssertEqual(reading, RemoteAppAllowList.Reading(isAdministrator: true, keyExists: true, value: nil))
        XCTAssertFalse(reading.allowsAnyProgram)
        XCTAssertTrue(reading.canChange)
        XCTAssertFalse(RemoteAppAllowList.Reading(value: 7).canChange)
        XCTAssertNil(RemoteAppAllowList.parseReading("SOLEIL-RAIL-V1\nvalue\tunsupported\n"))
        XCTAssertNil(RemoteAppAllowList.parseReading("admin\t1\n"))
        XCTAssertEqual(RemoteAppAllowList.parseReading("SOLEIL-RAIL-V1\nadmin\t0\nkey\t1\nvalue\t1\n")?.allowsAnyProgram,
                       true)

        let backup = RemoteAppAllowList.Backup(of: reading, server: "leo@pc:22")
        XCTAssertNil(backup.original)
        XCTAssertFalse(backup.createdKey)
        XCTAssertEqual(backup.restoreValue, .some(nil))
        XCTAssertEqual(RemoteAppAllowList.Backup(server: "s", original: 0, createdKey: false).restoreValue, .some(0))
        XCTAssertTrue(RemoteAppAllowList.Backup(server: "s", original: 7, createdKey: false).restoreValue == nil)
    }

    func testAllowListScriptsHoldOnlyConstants() throws {
        let set = try XCTUnwrap(RemoteAppAllowList.writeScript(1))
        XCTAssertTrue(set.source.contains("-Name 'fDisabledAllowList' -PropertyType DWord -Value 1 -Force"))
        XCTAssertFalse(set.source.contains("Remove-Item "))
        let restrict = try XCTUnwrap(RemoteAppAllowList.writeScript(0))
        XCTAssertTrue(restrict.source.contains("-Name 'fDisabledAllowList' -PropertyType DWord -Value 0 -Force"))
        XCTAssertTrue(restrict.source.contains("IsInRole"))
        let clear = try XCTUnwrap(RemoteAppAllowList.writeScript(nil, removeEmptyKey: true))
        XCTAssertTrue(clear.source.contains("Remove-ItemProperty"))
        XCTAssertTrue(clear.source.contains("SubKeyCount -eq 0"))
        XCTAssertNil(RemoteAppAllowList.writeScript(2))
        for script in [RemoteAppAllowList.readScript, set, restrict, clear, RemoteAppCatalog.startAppsScript] {
            XCTAssertLessThanOrEqual(script.command.utf8.count, RemoteScript.maximumCommandLength)
        }
        func outcome(_ text: String) -> ServerTuning.WriteOutcome {
            RemoteAppAllowList.writeOutcome(RemoteCommandOutput(status: 0, stdout: Data(text.utf8), stderr: []))
        }
        XCTAssertEqual(outcome("SOLEIL-RAIL written\n"), .written)
        XCTAssertEqual(outcome("SOLEIL-RAIL needs-admin\n"), .needsAdministrator)
        XCTAssertEqual(outcome("SOLEIL-RAIL failed Access denied\n"), .failed("Access denied"))
    }

    func testStartAppsBecomeRemoteApps() throws {
        let text = """
        SOLEIL-APPS-V1
        windows\tC:\\Windows
        app\t记事本\tC:\\Windows\\system32\\notepad.exe
        app\tCalculator\tMicrosoft.WindowsCalculator_8wekyb3d8bbwe!App
        app\t帮助\tC:\\Program Files\\App\\help.chm
        app\t记事本\tc:\\windows\\SYSTEM32\\notepad.exe
        SOLEIL-APPS-END
        """
        let listing = try XCTUnwrap(RemoteAppCatalog.parse(text))
        XCTAssertEqual(listing.windowsFolder, #"C:\Windows"#)
        XCTAssertEqual(Set(listing.apps.map(\.name)), ["Calculator", "帮助", "记事本"])
        XCTAssertEqual(listing.apps.count, 3)
        XCTAssertNil(RemoteAppCatalog.parse("SOLEIL-APPS-V1\napp\ta\tb\n"))

        let notepad = RemoteAppCatalog.remoteApp(for: StartApp(name: "记事本", appID: #"C:\Windows\system32\notepad.exe"#),
                                                 windowsFolder: listing.windowsFolder)
        XCTAssertEqual(notepad.program, #"C:\Windows\system32\notepad.exe"#)
        XCTAssertEqual(notepad.arguments, "")

        let calculator = StartApp(name: "Calculator", appID: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App")
        let packaged = RemoteAppCatalog.remoteApp(for: calculator, windowsFolder: #"C:\Windows\"#)
        XCTAssertEqual(packaged.program, #"C:\Windows\explorer.exe"#)
        XCTAssertEqual(packaged.arguments, #"shell:AppsFolder\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"#)
        XCTAssertNil(RemoteAppCatalog.problem(for: calculator, windowsFolder: listing.windowsFolder))
        XCTAssertNotNil(RemoteAppCatalog.problem(for: StartApp(name: "帮助", appID: #"C:\Program Files\App\help.chm"#),
                                                 windowsFolder: listing.windowsFolder))
        XCTAssertNotNil(RemoteAppCatalog.problem(for: StartApp(name: "a,b", appID: #"C:\a.exe"#),
                                                 windowsFolder: listing.windowsFolder))
    }

    func testExecResultMessages() {
        XCTAssertTrue(RemoteAppExecResult.detail(3).contains("允许打开任意程序"))
        XCTAssertFalse(RemoteAppExecResult.detail(3).contains("reg add"))
        XCTAssertFalse(RemoteAppExecResult.detail(3).contains("fDisabledAllowList"))
        XCTAssertEqual(RemoteAppExecResult.error(5, program: "记事本").title, "无法打开“记事本”")
        XCTAssertTrue(RemoteAppExecResult.reason(42).contains("42"))
    }
}
