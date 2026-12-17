import Foundation
@testable import SoleilCore
import XCTest

final class DeviceExtrasTests: XCTestCase {
    func testOlderFilesGetDefaults() throws {
        let json = #"{"id":"\#(UUID().uuidString)","name":"Old","host":"h"}"#
        let profile = try JSONDecoder().decode(ConnectionProfile.self, from: Data(json.utf8))
        XCTAssertEqual(profile.transferPriority, .session)
        XCTAssertEqual(profile.transferRateLimit, TransferPriority.defaultRate)
        XCTAssertEqual(profile.remoteApps, [])
        XCTAssertNil(profile.modifiedAt)

        let odd = #"{"id":"\#(UUID().uuidString)","transferPriority":"future","remoteApps":7}"#
        let tolerant = try JSONDecoder().decode(ConnectionProfile.self, from: Data(odd.utf8))
        XCTAssertEqual(tolerant.transferPriority, .session)
        XCTAssertEqual(tolerant.remoteApps, [])

        let low = #"{"id":"\#(UUID().uuidString)","transferPriority":"fixed","transferRateLimit":10}"#
        let clamped = try JSONDecoder().decode(ConnectionProfile.self, from: Data(low.utf8))
        XCTAssertEqual(clamped.transferPriority, .fixed)
        XCTAssertEqual(clamped.transferRateLimit, Int(TransferThrottle.minimumRate))
    }

    func testRateTitles() {
        XCTAssertEqual(TransferPriority.rateTitle(50_000), "50 KB/s")
        XCTAssertEqual(TransferPriority.rateTitle(1_000_000), "1 MB/s")
        XCTAssertEqual(TransferPriority.rateTitle(1_500_000), "1.5 MB/s")
        XCTAssertTrue(TransferPriority.rateChoices.contains(TransferPriority.defaultRate))
    }

    func testNewFieldsRoundTrip() throws {
        var profile = ConnectionProfile(name: "Win", host: "w")
        profile.transferPriority = .fixed
        profile.transferRateLimit = 500_000
        profile.remoteApps = [RemoteApp(name: "记事本", program: #"C:\Windows\notepad.exe"#, arguments: "a.txt")]
        profile.modifiedAt = Date(timeIntervalSince1970: 1_800_000_000)
        let decoded = try JSONDecoder().decode(ConnectionProfile.self, from: JSONEncoder().encode(profile))
        XCTAssertEqual(decoded, profile)
        let app = try JSONDecoder().decode(RemoteApp.self, from: Data(#"{"name":"x"}"#.utf8))
        XCTAssertEqual(app.program, "")
    }
}
