import Foundation
import XCTest
@testable import SoleilCore

final class RDPFileConnectionTests: XCTestCase {
    private func open(_ text: String) throws -> RDPFileConnection {
        try RDPFileConnection(file: RDPFile.parse(Data(text.utf8)))
    }

    func testRemoteAppFieldsAndArguments() throws {
        let request = try open(#"""
        full address:s:TEST.example:3390
        username:s:Alice
        domain:s:CORP
        remoteapplicationmode:i:1
        remoteapplicationname:s:System Information
        remoteapplicationprogram:s:C:\Windows\System32\msinfo32.exe
        remoteapplicationcmdline:s:/report "C:\example path\report,one.txt"
        """#)
        let app = try XCTUnwrap(request.app)
        let expected = #"/report "C:\example path\report,one.txt""#
        XCTAssertEqual(request.profile.host, "test.example")
        XCTAssertEqual(request.profile.port, 3390)
        XCTAssertEqual(request.profile.username, #"CORP\Alice"#)
        XCTAssertEqual(app.name, "System Information")
        XCTAssertEqual(app.program, #"C:\Windows\System32\msinfo32.exe"#)
        XCTAssertEqual(app.arguments, expected)
        let args = try RDPFileConnection.engineArguments(["/f", "/v:test.example:3390"], app: app)
        XCTAssertEqual(args.last, "/app-cmd:" + expected)
        XCTAssertFalse(args.contains("/f"))
        XCTAssertEqual(try RDPFileConnection.executeCommand(for: app),
                       .railExec(program: app.program, arguments: expected, workingDirectory: ""))
    }

    func testPublishedAliasAndExplicitDesktopMode() throws {
        let base = """
        full address:s:[2001:db8::1]:3390
        username:s:alice
        remoteapplicationprogram:s:||msinfo
        """
        let app = try open(base + "\nremoteapplicationmode:i:1")
        XCTAssertEqual(app.profile.host, "2001:db8::1")
        XCTAssertEqual(app.profile.port, 3390)
        XCTAssertEqual(app.app?.displayName, "msinfo")
        XCTAssertNil(try open(base + "\nremoteapplicationmode:i:0").app)
        XCTAssertThrowsError(try open(base + "\nremoteapplicationmode:s:1"))
    }

    func testPasswordPayloadAndResourceOrGatewayOptionsAreIgnored() throws {
        let text = """
        full address:s:pc.example
        username:s:alice
        password 51:b:123456789
        redirectclipboard:i:1
        redirectprinters:i:1
        redirectsmartcards:i:1
        drivestoredirect:s:*
        redirectcomports:i:1
        redirectwebauthn:i:1
        audiocapturemode:i:1
        gatewayhostname:s:other.example
        gatewayusagemethod:i:1
        alternate shell:s:fake.exe
        """
        let file = RDPFile.parse(Data(text.utf8))
        XCTAssertEqual(file["password 51"], "")
        XCTAssertFalse(String(describing: file.entries).contains("123456789"))
        let opened = try RDPFileConnection(file: file)
        XCTAssertEqual(opened.profile.devices, DeviceOptions())
        XCTAssertEqual(opened.profile.extraArguments, "")
        XCTAssertNil(opened.app)
        XCTAssertEqual(opened.ignoredFieldCount, 10, "redirectclipboard is read now")
        let explicitlyImported = try file.importProfile(name: "Device")
        XCTAssertTrue(explicitlyImported.profile.devices.printers)
        XCTAssertTrue(explicitlyImported.profile.extraArguments.contains("other.example"))
    }

    func testExplicitLibraryImportRespectsClipboardWithoutRedirectingOtherResources() throws {
        let base = """
        full address:s:pc.example
        redirectprinters:i:1
        redirectsmartcards:i:1
        drivestoredirect:s:*
        audiocapturemode:i:1
        gatewayhostname:s:other.example
        audiomode:i:1
        """
        for (entry, mode): (String, DeviceOptions.ClipboardMode) in [
            ("", DeviceOptions().clipboard), ("redirectclipboard:i:0", .off), ("redirectclipboard:i:1", .bidirectional),
        ] {
            let file = RDPFile.parse(Data((base + "\n" + entry).utf8))
            let imported = try file.importLibraryProfile(name: "Test PC").profile
            XCTAssertEqual(imported.devices, DeviceOptions(clipboard: mode, sound: .remote))
            XCTAssertTrue(imported.extraArguments.isEmpty)
        }
    }

    func testOpeningFileHonorsADisabledClipboard() throws {
        let opened = try open("full address:s:pc.example\nredirectclipboard:i:0\naudiomode:i:2")
        XCTAssertEqual(opened.profile.devices, DeviceOptions(clipboard: .off, sound: .off))
        XCTAssertEqual(opened.ignoredFieldCount, 0)
        // 1 never widens: it keeps the new-device default.
        let allowed = try open("full address:s:pc.example\nredirectclipboard:i:1")
        XCTAssertEqual(allowed.profile.devices.clipboard, DeviceOptions().clipboard)
    }

    /// Off, Mac → remote only, remote → Mac only, both ways, and text both ways with files off:
    /// direct open, library import and export-then-import agree.
    func testClipboardPolicyAcrossOpenImportAndExport() throws {
        let cases: [(DeviceOptions, Int)] = [
            (DeviceOptions(clipboard: .off), 0), (DeviceOptions(clipboard: .toRemote), 0),
            (DeviceOptions(clipboard: .toLocal), 0), (DeviceOptions(clipboard: .bidirectional), 1),
            (DeviceOptions(clipboard: .bidirectional, filePaste: .off), 0),
            (DeviceOptions(clipboard: .bidirectional, filePaste: .toRemote), 0),
        ]
        for (devices, expected) in cases {
            var device = ConnectionProfile(name: "PC", host: "pc.example", username: "alice")
            device.devices = devices
            let exported = RDPFile.export(device)
            XCTAssertTrue(exported.contains("redirectclipboard:i:\(expected)\r\n"), "\(devices)")
            let file = RDPFile.parse(Data(exported.utf8))
            let reopened = try RDPFileConnection(file: file).profile.devices.clipboard
            let reimported = try file.importLibraryProfile(name: "PC").profile.devices.clipboard
            XCTAssertEqual(reopened, expected == 0 ? .off : DeviceOptions().clipboard, "\(devices)")
            XCTAssertEqual(reimported, expected == 0 ? .off : .bidirectional, "\(devices)")
        }
    }

    func testARunningSessionWithAMoreOpenClipboardDoesNotTakeTheProgram() throws {
        let endpoint = "full address:s:pc.example:3399\nusername:s:alice\nremoteapplicationmode:i:1"
        let running = try open(endpoint + "\nremoteapplicationprogram:s:||first").profile
        let closed = try open(endpoint + "\nremoteapplicationprogram:s:||next\nredirectclipboard:i:0")
        XCTAssertNil(closed.runningSession(in: [running]), "the open clipboard would reach this program")
        var quiet = running
        quiet.devices.clipboard = .off
        XCTAssertEqual(closed.runningSession(in: [quiet]), quiet.id)
        var textOnly = running
        textOnly.devices.filePaste = .off
        let open = try open(endpoint + "\nremoteapplicationprogram:s:||next")
        XCTAssertEqual(open.runningSession(in: [textOnly]), textOnly.id, "a narrower session may take it")
        XCTAssertNil(closed.runningSession(in: [textOnly]))
    }

    func testSavedDeviceMustMatchUserHostPortAndUniqueDirectRoute() throws {
        let opened = try open("full address:s:pc.example:3399\nusername:s:alice")
        var saved = ConnectionProfile(name: "PC", host: "different.example", username: "Alice")
        saved.routes = [Route(name: "Direct", host: "PC.EXAMPLE", port: 3399)]
        XCTAssertEqual(opened.savedDevice(in: [saved])?.id, saved.id)
        XCTAssertEqual(opened.credentialRoute(in: [saved])?.route?.id, saved.routes.first?.id)
        var wrong = saved
        wrong.username = "bob"
        XCTAssertNil(opened.credentialRoute(in: [wrong]))
        wrong = saved
        wrong.routes[0].port = 3389
        XCTAssertNil(opened.credentialRoute(in: [wrong]))
        wrong = saved
        wrong.routes[0].enabled = false
        XCTAssertNil(opened.credentialRoute(in: [wrong]))
        wrong = saved
        wrong.extraArguments = "/gateway:g:gateway.example"
        XCTAssertNil(opened.credentialRoute(in: [wrong]))
        XCTAssertNil(opened.credentialRoute(in: [saved, saved.duplicated()]))
        var missing = try open("full address:s:pc.example:3399")
        missing.setUsernameIfMissing("Alice")
        XCTAssertEqual(missing.profile.username, "Alice")
        XCTAssertNil(missing.credentialRoute(in: [saved]))
    }

    func testOnlyRemoteAppReusesMatchingLiveSessionAndQueueKeepsOrder() throws {
        let endpoint = "full address:s:pc.example:3399\nusername:s:alice"
        let first = try open(endpoint + "\nremoteapplicationmode:i:1\nremoteapplicationprogram:s:||first")
        let next = try open(endpoint + "\nremoteapplicationmode:i:1\nremoteapplicationprogram:s:||next")
        let third = try open(endpoint + "\nremoteapplicationmode:i:1\nremoteapplicationprogram:s:||third")
        let candidates = [ConnectionProfile(name: "Different port", host: "pc.example", port: 3389, username: "alice"),
                          ConnectionProfile(name: "Different account", host: "pc.example", port: 3399, username: "bob"),
                          first.profile]
        XCTAssertEqual(next.runningSession(in: candidates), first.profile.id)
        XCTAssertNil(try open(endpoint).runningSession(in: candidates))
        var tunneled = first.profile
        tunneled.tunnel = SSHTunnelOptions(enabled: true, host: "jump.example")
        XCTAssertNil(next.runningSession(in: [tunneled]))
        var queue = RDPFileProgramQueue()
        queue.append(try XCTUnwrap(next.app), for: first.profile.id)
        queue.append(try XCTUnwrap(third.app), for: first.profile.id)
        XCTAssertEqual(queue.first(for: first.profile.id)?.program, "||next")
        XCTAssertEqual(queue.first(for: first.profile.id)?.program, "||next", "a not-ready first request stays at the head")
        XCTAssertEqual(queue.removeFirst(for: first.profile.id)?.program, "||next")
        XCTAssertEqual(queue.first(for: first.profile.id)?.program, "||third")
        queue.clear(for: first.profile.id)
        XCTAssertTrue(queue.isEmpty(for: first.profile.id))
    }

    func testRejectsInvalidTypedEndpointAndAppFields() throws {
        XCTAssertThrowsError(try open("full address:i:123\nalternate full address:s:valid.example"))
        XCTAssertThrowsError(try open("full address:s:pc.example\nserver port:s:3390"))
        XCTAssertThrowsError(try open("full address:s:pc.example:-1"))
        XCTAssertThrowsError(try open("full address:s:pc.example\nremoteapplicationmode:i:1"))
        XCTAssertThrowsError(try open("full address:s:pc.example\nusername:s:bad\tuser"))
        var bad = RemoteApp(name: "App", program: "app.exe", arguments: "unsafe\nnew option")
        XCTAssertThrowsError(try RDPFileConnection.engineArguments([], app: bad))
        bad.arguments = String(repeating: "a", count: 8_000)
        XCTAssertThrowsError(try RDPFileConnection.executeCommand(for: bad))
    }
}
