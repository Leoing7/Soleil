import XCTest
@testable import SoleilCore

final class AWDLLowLatencyTests: XCTestCase {
    private func action(enabled: Bool = true, ready: Bool = true, session: Bool = true, wifi: Bool = true,
                        up: Bool? = true, ours: Bool = false) -> AWDLLowLatency.Action {
        AWDLLowLatency.action(enabled: enabled, ready: ready, sessionActive: session, onWiFi: wifi,
                              awdlUp: up, disabledByUs: ours)
    }

    func testDisablesOnlyWhileASessionRunsOverWiFi() {
        XCTAssertEqual(action(), .disable)
        XCTAssertEqual(action(up: false, ours: true), .none)
        XCTAssertEqual(action(up: nil), .none)
        XCTAssertEqual(action(session: false), .none)
        XCTAssertEqual(action(wifi: false), .none)
        XCTAssertEqual(action(enabled: false), .none)
        XCTAssertEqual(action(ready: false), .none)
    }

    func testTakesItDownAgainWhenMacOSBringsItBack() {
        XCTAssertEqual(action(up: true, ours: true), .disable)
    }

    func testRestoresOnlyWhatSoleilTookDown() {
        XCTAssertEqual(action(session: false, up: false, ours: true), .restore)
        XCTAssertEqual(action(wifi: false, up: false, ours: true), .restore)
        XCTAssertEqual(action(enabled: false, up: false, ours: true), .restore)
        // Crash recovery: the marker survives, so the next launch restores even without a session.
        XCTAssertEqual(action(session: false, up: nil, ours: true), .restore)
        XCTAssertEqual(action(session: false, up: false, ours: false), .none)
    }

    func testIfconfigArguments() {
        XCTAssertEqual(AWDLLowLatency.ifconfigArguments(.disable), ["awdl0", "down"])
        XCTAssertEqual(AWDLLowLatency.ifconfigArguments(.restore), ["awdl0", "up"])
        XCTAssertNil(AWDLLowLatency.ifconfigArguments(.none))
    }

    func testSudoersRuleAllowsOnlyTheTwoCommands() {
        XCTAssertEqual(AWDLLowLatency.sudoersRule(user: "leo"),
                       "leo ALL=(root) NOPASSWD: /sbin/ifconfig awdl0 down, /sbin/ifconfig awdl0 up")
        for bad in ["", "-leo", "leo ALL=(ALL) ALL", "le'o", "le\"o", "leo,root", "léo", String(repeating: "a", count: 65)] {
            XCTAssertNil(AWDLLowLatency.sudoersRule(user: bad), bad)
        }
    }

    func testInstallScriptValidatesBeforeInstalling() throws {
        let rule = try XCTUnwrap(AWDLLowLatency.sudoersRule(user: "leo"))
        let script = AWDLLowLatency.installScript(rule: rule)
        let visudo = try XCTUnwrap(script.range(of: "visudo -cf"))
        let install = try XCTUnwrap(script.range(of: "/usr/bin/install -m 0440 -o root -g wheel"))
        XCTAssertLessThan(visudo.lowerBound, install.lowerBound)
        XCTAssertTrue(script.hasPrefix("set -e"))
        XCTAssertTrue(script.contains("'\(rule)'"))
        XCTAssertTrue(script.contains(AWDLLowLatency.sudoersPath))
    }

    func testAppleScriptEscapesQuotesAndBackslashes() {
        let source = AWDLLowLatency.administratorAppleScript(#"printf '%s\n' "$t""#)
        XCTAssertEqual(source, #"do shell script "printf '%s\\n' \"$t\"" with administrator privileges"#)
    }

    func testUninstallLeavesTheInterfaceUp() {
        XCTAssertTrue(AWDLLowLatency.uninstallScript.contains("rm -f /etc/sudoers.d/soleil-awdl"))
        XCTAssertTrue(AWDLLowLatency.uninstallScript.hasSuffix("/sbin/ifconfig awdl0 up"))
    }
}
