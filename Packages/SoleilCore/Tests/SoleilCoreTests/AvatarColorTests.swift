import XCTest
@testable import SoleilCore

final class AvatarColorTests: XCTestCase {
    func testAHostKeepsItsColourAcrossLaunchesAndCase() {
        // Fixed expectations: a changed hash would recolour every host the user knows by colour.
        XCTAssertEqual(AvatarColor.automatic(forName: "arch"), AvatarColor.automatic(forName: "ARCH"))
        XCTAssertEqual(AvatarColor.automatic(forName: "arch"), .jade)
        XCTAssertEqual(AvatarColor.automatic(forName: "gpu1"), .amber)
        XCTAssertEqual(AvatarColor.automatic(forName: "jumpbox"), .lilac)
        let spread = Set(["arch", "labpc", "gpu1", "workpc", "jumpbox", "mini", "nas", "pi", "web", "db"]
            .map(AvatarColor.automatic(forName:)))
        XCTAssertGreaterThan(spread.count, 3, "ten hosts should not share a couple of colours")
    }

    func testADeviceIsColouredByItsKindUnlessChosen() {
        var profile = ConnectionProfile()
        XCTAssertEqual(profile.effectiveAvatarColor, .sky)
        profile.iconID = "macmini"
        XCTAssertEqual(profile.effectiveAvatarColor, .indigo)
        profile.iconID = "server"
        XCTAssertEqual(profile.effectiveAvatarColor, .jade)
        profile.iconID = "cloud"
        XCTAssertEqual(profile.effectiveAvatarColor, .amber)
        profile.remote.system = .windows
        XCTAssertEqual(profile.effectiveAvatarColor, .sky, "the chosen system wins over the icon")
        profile.avatarColor = .coral
        XCTAssertEqual(profile.effectiveAvatarColor, .coral)
    }

    func testTheColourIsStoredAndOldOrUnknownValuesReadAsAutomatic() throws {
        var profile = ConnectionProfile()
        profile.avatarColor = .lilac
        let data = try JSONEncoder().encode(profile)
        XCTAssertEqual(try JSONDecoder().decode(ConnectionProfile.self, from: data).avatarColor, .lilac)

        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        json["avatarColor"] = "chartreuse"
        let unknown = try JSONSerialization.data(withJSONObject: json)
        XCTAssertNil(try JSONDecoder().decode(ConnectionProfile.self, from: unknown).avatarColor)
        json.removeValue(forKey: "avatarColor")
        let old = try JSONSerialization.data(withJSONObject: json)
        XCTAssertNil(try JSONDecoder().decode(ConnectionProfile.self, from: old).avatarColor)

        let meta = SSHHostMeta(avatarColor: .emerald)
        let decoded = try JSONDecoder().decode(SSHHostMeta.self, from: JSONEncoder().encode(meta))
        XCTAssertEqual(decoded.avatarColor, .emerald)
        XCTAssertNil(try JSONDecoder().decode(SSHHostMeta.self, from: Data("{}".utf8)).avatarColor)
    }
}
