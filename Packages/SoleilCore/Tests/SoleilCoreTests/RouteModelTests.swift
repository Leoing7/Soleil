import XCTest
@testable import SoleilCore

final class RouteModelTests: XCTestCase {
    func testRouteOnlyOverridesItsOwnEffectiveProfile() {
        let device = ConnectionProfile(name: "Desk", host: "direct.example", username: "local",
                                       tunnel: SSHTunnelOptions(host: "relay.example"))
        var route = Route(name: "Relay", mode: .sshTunnel, host: "localhost", port: 3389)
        route.quality.codec = .avc420
        route.quality.visualEffects = VisualEffects(preset: .bestQuality)
        route.qualityPreset = .qualityFirst
        let resolved = route.applying(to: device)
        XCTAssertEqual(device.host, "direct.example")
        XCTAssertFalse(device.tunnel.enabled)
        XCTAssertEqual(device.display.codec, .avc444)
        XCTAssertEqual(resolved.id, device.id)
        XCTAssertEqual(resolved.host, "localhost")
        XCTAssertTrue(resolved.tunnel.enabled)
        XCTAssertEqual(resolved.tunnel.host, "relay.example")
        XCTAssertEqual(resolved.display.codec, .avc420)
        XCTAssertEqual(resolved.experience.visualEffects.preset, .bestQuality)
        XCTAssertEqual(resolved.qualityPreset, .qualityFirst)
    }

    func testRouteWithoutOptionalQualityFieldsDecodesWithDefaults() throws {
        let data = Data(#"{"name":"Local","host":"lan.example","quality":{"network":"lan"}}"#.utf8)
        let route = try JSONDecoder().decode(Route.self, from: data)
        XCTAssertTrue(route.enabled)
        XCTAssertEqual(route.port, ConnectionProfile.defaultPort)
        XCTAssertEqual(route.quality.network, .lan)
        XCTAssertNil(route.quality.codec)
        XCTAssertEqual(route.qualityPreset, .balanced)
    }
}
