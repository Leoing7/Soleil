import XCTest
@testable import SoleilCore

final class SessionQualityTests: XCTestCase {
    func testPresetsUseRouteSettingsAsBalancedBaseline() {
        var device = ConnectionProfile(name: "Desktop", host: "device.test", username: "user")
        device.display.codec = .progressive
        device.experience.visualEffects = VisualEffects(preset: .custom)
        let route = Route(mode: .direct, host: "lan.test", quality: RouteQualityOverrides(codec: .gfxAuto))
        var configured = route.applying(to: device)
        XCTAssertEqual(configured.applyingSessionQuality(powerSaving: false), configured)

        configured.qualityPreset = .qualityFirst
        let high = configured.applyingSessionQuality(powerSaving: false)
        XCTAssertEqual(high.display.codec, .avc444)
        XCTAssertEqual(high.display.pixelDensity, .retina)
        XCTAssertEqual(high.experience.visualEffects.preset, .bestQuality)

        configured.qualityPreset = .performanceFirst
        let low = configured.applyingSessionQuality(powerSaving: false)
        XCTAssertEqual(low.display.codec, .avc420)
        XCTAssertEqual(low.display.pixelDensity, .standard)
        XCTAssertFalse(low.display.dynamicResolution)
        XCTAssertEqual(low.experience.visualEffects.preset, .lowBandwidth)
        XCTAssertEqual(device.display.codec, .progressive)
    }

    func testPowerOverridePreservesDeviceRedirection() {
        var profile = ConnectionProfile()
        profile.qualityPreset = .qualityFirst
        profile.devices.camera = true
        profile.devices.microphone = true
        profile.devices.sound = .remote

        let effective = profile.applyingSessionQuality(powerSaving: true)
        XCTAssertEqual(effective.display.pixelDensity, .standard)
        XCTAssertEqual(effective.display.codec, .avc420)
        XCTAssertFalse(effective.display.dynamicResolution)
        XCTAssertEqual(effective.devices, profile.devices)
        XCTAssertEqual(effective.qualityPreset, .qualityFirst)
    }

    func testPowerPolicyOptInAndThreshold() {
        let state = SessionPowerState(lowPowerMode: true, onBattery: true, batteryFraction: 0.19)
        XCTAssertFalse(PowerQualityPolicy().usesPowerQuality(for: state))
        XCTAssertTrue(PowerQualityPolicy(enabled: true).usesPowerQuality(for: state))
        XCTAssertFalse(PowerQualityPolicy(enabled: true).usesPowerQuality(for: SessionPowerState(onBattery: true)))
        let onBattery = PowerQualityPolicy(enabled: true, forLowPowerMode: false, onBattery: true)
        XCTAssertTrue(onBattery.usesPowerQuality(for: SessionPowerState(onBattery: true)))
        let lowBattery = PowerQualityPolicy(enabled: true, forLowPowerMode: false, forLowBattery: true)
        XCTAssertFalse(lowBattery.usesPowerQuality(for: SessionPowerState(batteryFraction: 0.2)))
        XCTAssertTrue(lowBattery.usesPowerQuality(for: SessionPowerState(batteryFraction: 0.199)))
        XCTAssertFalse(lowBattery.usesPowerQuality(for: SessionPowerState()))
    }
}
