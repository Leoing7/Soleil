import Foundation
import XCTest
@testable import SoleilCore

final class Batch4ContractTests: XCTestCase {
    func testOldExperienceConfigurationKeepsConservativeDefaults() throws {
        let old = try JSONDecoder().decode(ExperienceOptions.self, from: Data(#"{"network":"auto"}"#.utf8))
        XCTAssertEqual(old.keyboardMode, .scancode)
        XCTAssertEqual(old.scrollSpeed, 1)
        XCTAssertEqual(old.systemShortcuts.resolvedMode(deviceIconID: "macmini"), .fullscreen)
        XCTAssertEqual(old.systemShortcuts.resolvedMode(deviceIconID: "pc"), .off)
        XCTAssertEqual(old.systemShortcuts.resolvedMode(deviceIconID: "desktop"), .off)
        XCTAssertEqual(old.networkTuning, NetworkTuningOptions())
        XCTAssertFalse(old.experimentalUDP)
    }

    func testInputOptionsRoundTripAndValidateScrollRange() throws {
        let options = ExperienceOptions(keyboardMode: .text,
                                        systemShortcuts: SystemShortcutOptions(mode: .focused, groups: [.appMenu]),
                                        scrollSpeed: 2.5,
                                        networkTuning: NetworkTuningOptions(sshInteractiveQoS: true),
                                        experimentalUDP: true)
        let data = try JSONEncoder().encode(options)
        XCTAssertEqual(try JSONDecoder().decode(ExperienceOptions.self, from: data), options)
        let invalid = try JSONDecoder().decode(ExperienceOptions.self, from: Data(#"{"scrollSpeed":9}"#.utf8))
        XCTAssertEqual(invalid.scrollSpeed, 1)
    }

    func testKeyboardControlRequestAndKnownEventNames() throws {
        let request = EngineControlRequest(id: 7, command: .keyboardMode(.text))
        let message = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        XCTAssertEqual(message["cmd"] as? String, "keyboard-mode")
        XCTAssertEqual(message["mode"] as? String, "text")
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"keyboard-mode","mode":"scancode","reason":"server-no-unicode"}"#),
                       .keyboardMode(mode: .scancode, reason: .serverNoUnicode))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"system-shortcuts","authorized":false}"#),
                       .systemShortcuts(authorized: false))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"hotkey","name":"session-8"}"#),
                       .hotkey(.session8))
        XCTAssertEqual(EngineHotkey.session8.sessionNumber, 8)
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"hotkey","name":"settings"}"#),
                       .hotkey(.settings))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"hotkey","name":"devices"}"#),
                       .hotkey(.devices))
        XCTAssertNil(EngineHotkey.devices.sessionNumber)
    }

    func testConnectionPhaseRequiresNumericTimeAndKnownPhase() {
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"connection-phase","phase":"first-frame","elapsedMs":190}"#),
                       .connectionPhase(.firstFrame, elapsedMs: 190))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"connection-phase","phase":"tls-completed","elapsedMs":-1}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"connection-phase","phase":"unknown","elapsedMs":100}"#))
    }
}
