import UIKit
import XCTest

@MainActor
final class SSHDeckUITests: XCTestCase {
    override func setUp() async throws {
        continueAfterFailure = false
        if UIDevice.current.userInterfaceIdiom == .pad { XCUIDevice.shared.orientation = .landscapeLeft }
    }

    private func control(_ label: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: label).firstMatch
    }

    func testBundleNavigationAndPairEntry() {
        let app = XCUIApplication()
        if let port = ProcessInfo.processInfo.environment["SSHDECK_FIXTURE_PORT"] {
            app.launchArguments = ["-sshdeck-fixture-port", port]
        }
        app.launch()
        if UIDevice.current.userInterfaceIdiom == .pad {
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
        }
        let pair = control("配对", in: app)
        XCTAssertTrue(pair.waitForExistence(timeout: 15))
        for tab in ["主机", "终端", "笔记本", "隧道", "设置"] {
            XCTAssertTrue(app.buttons[tab].exists, "Missing mobile tab \(tab)")
        }
        pair.tap()
        XCTAssertTrue(app.secureTextFields["pair-uri"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["扫码配对"].exists)
        app.buttons["关闭"].tap()
        XCTAssertTrue(app.buttons["设置"].waitForExistence(timeout: 5))
        app.buttons["设置"].tap()
        let appearance = control("浅色", in: app)
        XCTAssertTrue(appearance.waitForExistence(timeout: 5))
        appearance.tap()
        app.buttons["保存显示设置"].tap()
        let system = control("跟随系统", in: app)
        XCTAssertTrue(system.waitForExistence(timeout: 5))
        system.tap()
        app.buttons["保存显示设置"].tap()
        app.buttons["设置应用锁"].tap()
        XCTAssertTrue(app.secureTextFields["lock-setup-pin"].waitForExistence(timeout: 8))
        app.buttons["取消"].tap()

        app.buttons["主机"].tap()
        control("添加", in: app).tap()
        let name = app.textFields["名称"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("fixture")
        XCTAssertEqual(name.value as? String, "fixture")
        let save = app.buttons["保存"]
        XCTAssertTrue(save.isHittable, "The sheet footer must be reachable while editing")
        app.buttons["取消"].tap()
    }

    func testForegroundRDPHandoffAndBackgroundCleanup() throws {
        guard let port = ProcessInfo.processInfo.environment["SSHDECK_FIXTURE_PORT"], Int(port) != nil else {
            throw XCTSkip("Requires the loopback fixture")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-sshdeck-fixture-port", port, "-sshdeck-smoke-screen", "devices"]
        app.launch()
        let share = app.buttons["分享 .rdp"].firstMatch
        XCTAssertTrue(share.waitForExistence(timeout: 15))
        share.tap()
        // The system replaces the activity controller's view with a remote
        // service after it finishes resolving the file preview.
        let panel = app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH 'Soleil-' OR label IN %@",
            ["Save to Files", "保存到“文件”", "Copy"]
        )).firstMatch
        XCTAssertTrue(panel.waitForExistence(timeout: 10))
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 6) || app.state == .runningBackgroundSuspended)
        app.activate()
        XCTAssertTrue(share.waitForExistence(timeout: 10))
        XCTAssertTrue(panel.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["关闭转发"].waitForNonExistence(timeout: 6))
    }

    func testDesktopPairAndTerminalThroughLoopbackFixture() throws {
        guard let port = ProcessInfo.processInfo.environment["SSHDECK_FIXTURE_PORT"], Int(port) != nil else {
            throw XCTSkip("Set TEST_RUNNER_SSHDECK_FIXTURE_PORT to the local fixture's port")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-sshdeck-fixture-port", port]
        app.launch()

        let pair = control("配对", in: app)
        XCTAssertTrue(pair.waitForExistence(timeout: 15))
        pair.tap()
        let fixture = app.buttons["pair-fixture"]
        XCTAssertTrue(fixture.waitForExistence(timeout: 8))
        fixture.tap()
        let confirm = app.buttons["pair-confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 12))
        confirm.tap()
        XCTAssertTrue(app.staticTexts["pair-imported"].waitForExistence(timeout: 8))
        app.buttons["完成"].tap()

        let terminal = app.buttons["连接终端 API 生产节点"]
        XCTAssertTrue(terminal.waitForExistence(timeout: 8))
        let privacy = control("隐私防窥", in: app)
        XCTAssertTrue(privacy.exists)
        privacy.tap()
        privacy.tap()
        terminal.tap()
        XCTAssertTrue(app.buttons["Esc"].waitForExistence(timeout: 12))
        XCTAssertTrue(app.staticTexts["生产"].exists)

        let quick = control("快捷指令", in: app)
        XCTAssertTrue(quick.exists)
        quick.tap()
        let command = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "查看服务日志")).firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 8))
        command.tap()
        XCTAssertTrue(app.staticTexts["发送预览"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["发送"].exists)
        app.buttons["取消"].tap()

        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(app.staticTexts["已连接"].waitForExistence(timeout: 12))
    }
}
