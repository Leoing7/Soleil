import Foundation
@testable import SoleilCore
import XCTest

final class QuickConnectTests: XCTestCase {
    func testParsesAddresses() {
        XCTAssertEqual(QuickConnect.address("192.168.1.5"), .init(username: nil, host: "192.168.1.5", port: 3389))
        XCTAssertEqual(QuickConnect.address(" leo@pc.local:3390 "), .init(username: "leo", host: "pc.local", port: 3390))
        XCTAssertEqual(QuickConnect.address("[fe80::1%en0]:3389"), .init(username: nil, host: "fe80::1%en0", port: 3389))
        XCTAssertEqual(QuickConnect.address("fe80::1"), .init(username: nil, host: "fe80::1", port: 3389))
        XCTAssertEqual(QuickConnect.address("mini:3390"), .init(username: nil, host: "mini", port: 3390))
        XCTAssertEqual(QuickConnect.address("localhost")?.host, "localhost")
        XCTAssertNil(QuickConnect.address("mini"), "a bare word is a search")
        XCTAssertNil(QuickConnect.address("a b"))
        XCTAssertNil(QuickConnect.address("host:0"))
        XCTAssertNil(QuickConnect.address("host:99999"))
        XCTAssertNil(QuickConnect.address("@host.lan"))
        XCTAssertNil(QuickConnect.address("x/y.lan"))
        XCTAssertNil(QuickConnect.address("h;rm.lan"))
        XCTAssertEqual(QuickConnect.address("leo@mini")?.host, "mini", "a user name makes it an address")
    }

    func testFuzzyMatchesNameAndAddressBestFirst() {
        var office = ConnectionProfile(name: "办公室 Windows", host: "10.0.0.8", username: "leo")
        office.lastConnectedAt = Date(timeIntervalSince1970: 100)
        var mini = ConnectionProfile(name: "Mac mini", host: "192.168.50.198", username: "maple")
        mini.lastConnectedAt = Date(timeIntervalSince1970: 200)
        let nas = ConnectionProfile(name: "NAS", host: "nas.lan", port: 3390, username: "admin")
        let all = [office, mini, nas]
        XCTAssertEqual(QuickConnect.matches("mini", in: all).map(\.name), ["Mac mini"])
        XCTAssertEqual(QuickConnect.matches("mcmn", in: all).map(\.name), ["Mac mini"], "letters in order")
        XCTAssertEqual(QuickConnect.matches("192.168", in: all).first?.name, "Mac mini")
        XCTAssertEqual(QuickConnect.matches("nas.lan:3390", in: all).first?.name, "NAS")
        XCTAssertEqual(QuickConnect.matches("", in: all).map(\.name), ["Mac mini", "办公室 Windows", "NAS"],
                       "recent first without a query")
        XCTAssertEqual(QuickConnect.matches("办公", in: all).map(\.name), ["办公室 Windows"])
        XCTAssertTrue(QuickConnect.matches("zzz", in: all).isEmpty)

        XCTAssertEqual(QuickConnect.saved(.init(username: nil, host: "NAS.lan", port: 3390), in: all)?.name, "NAS")
        XCTAssertNil(QuickConnect.saved(.init(username: nil, host: "nas.lan", port: 3389), in: all))
        XCTAssertEqual(QuickConnect.usualUsername(in: all + [ConnectionProfile(username: "leo")], fallback: "me"), "leo")
        XCTAssertEqual(QuickConnect.usualUsername(in: [], fallback: "me"), "me")
        let made = QuickConnect.profile(for: .init(username: nil, host: "1.2.3.4", port: 3389), defaultUsername: "leo")
        XCTAssertTrue(made.validationIssues().isEmpty, "\(made.validationIssues())")
    }

    func testProgramsAcrossDevicesKeepTheirDeviceAndState() {
        let excel = RemoteApp(name: "Excel", program: "C:\\Office\\EXCEL.EXE")
        let excelHome = RemoteApp(name: "Excel", program: "C:\\Office\\EXCEL.EXE")
        var office = ConnectionProfile(name: "办公机", host: "10.0.0.8", username: "leo")
        office.remoteApps = [excel, RemoteApp(name: "记事本", program: "notepad.exe")]
        office.lastConnectedAt = Date(timeIntervalSince1970: 100)
        var home = ConnectionProfile(name: "家里", host: "10.0.0.9", username: "leo")
        home.remoteApps = [excelHome]
        home.lastConnectedAt = Date(timeIntervalSince1970: 200)
        let all = [office, home]

        // Same-named programs on two devices: two results, each bound to its own device.
        let plain = QuickConnect.programMatches("exc", in: all)
        XCTAssertEqual(plain.map(\.title), ["Excel · 家里", "Excel · 办公机"], "recent device first on a tie")
        XCTAssertEqual(plain.map(\.profileID), [home.id, office.id])
        XCTAssertEqual(plain.map(\.app.id), [excelHome.id, excel.id])
        XCTAssertNotEqual(plain[0].id, plain[1].id)

        // An offline device stays listed, after the online one.
        let offline = QuickConnect.programMatches("excel", in: all, isOffline: { $0 == home.id })
        XCTAssertEqual(offline.map(\.profileID), [office.id, home.id])
        XCTAssertEqual(offline.map(\.isOffline), [false, true])

        // A running program comes first; one not yet running is still offered.
        let running = QuickConnect.programMatches("excel", in: all, isRunning: { $0 == office.id && $1.id == excel.id })
        XCTAssertEqual(running.map(\.profileID), [office.id, home.id])
        XCTAssertEqual(running.map(\.isRunning), [true, false])

        XCTAssertEqual(QuickConnect.programMatches("excel 办公", in: all).first?.profileID, office.id,
                       "the device name narrows it")
        XCTAssertEqual(QuickConnect.programMatches("记事", in: all).map(\.title), ["记事本 · 办公机"])
        XCTAssertTrue(QuickConnect.programMatches("", in: all).isEmpty)
        XCTAssertTrue(QuickConnect.programMatches("word", in: all).isEmpty)
    }
}
