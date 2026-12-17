import XCTest
@testable import SoleilCore

final class ShellWordsTests: XCTestCase {
    func testSplitting() throws {
        XCTAssertEqual(try ShellWords.split(""), [])
        XCTAssertEqual(try ShellWords.split("  a   b\tc "), ["a", "b", "c"])
        XCTAssertEqual(try ShellWords.split(#"'a b' "c d" e\ f"#), ["a b", "c d", "e f"])
        XCTAssertEqual(try ShellWords.split(#""say \"hi\"" 'it''s'"#), [#"say "hi""#, "its"])
        XCTAssertEqual(try ShellWords.split(#"/d:"MY DOMAIN""#), ["/d:MY DOMAIN"])
        XCTAssertEqual(try ShellWords.split(#""a\nb""#), [#"a\nb"#])
        XCTAssertEqual(try ShellWords.split("''"), [""])
    }

    func testErrors() {
        XCTAssertThrowsError(try ShellWords.split("'open"))
        XCTAssertThrowsError(try ShellWords.split(#""open"#))
        XCTAssertThrowsError(try ShellWords.split(#"trailing\"#))
    }

    func testQuote() {
        XCTAssertEqual(ShellWords.quote("/v:host:3389"), "/v:host:3389")
        XCTAssertEqual(ShellWords.quote("a b"), "'a b'")
        XCTAssertEqual(ShellWords.quote("it's"), #"'it'\''s'"#)
        XCTAssertEqual(ShellWords.quote(""), "''")
    }
}

final class FreeRDPEventParserTests: XCTestCase {
    func testInputSourceCarriesOnlyLocalMetadata() {
        let prefix = FreeRDPEventParser.prefix + " "
        XCTAssertEqual(FreeRDPEventParser.parse(prefix + #"{"v":1,"type":"input-source","ascii":false,"shortLabel":"中","name":"简体拼音"}"#),
                       .inputSource(EngineInputSource(ascii: false, shortLabel: "中", name: "简体拼音")))
        XCTAssertEqual(FreeRDPEventParser.parse(prefix + #"{"v":1,"type":"input-source","source":"local","ascii":true,"shortLabel":"英","name":"ABC"}"#),
                       .inputSource(EngineInputSource(ascii: true, shortLabel: "英", name: "ABC")))
        XCTAssertNil(FreeRDPEventParser.parse(prefix + #"{"v":1,"type":"input-source","source":"remote","ascii":true,"shortLabel":"英","name":"ABC"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(prefix + #"{"v":1,"type":"input-source","shortLabel":"英","name":"ABC"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(prefix + #"{"v":1,"type":"input-source","ascii":true,"shortLabel":" ","name":"ABC"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(prefix + #"{"v":1,"type":"input-source","ascii":true,"shortLabel":"英","name":"ABC\nDEF"}"#))
    }

    func testReconnectEvents() {
        XCTAssertEqual(
            FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"reconnecting","attempt":2,"max":8,"delayMs":2000}"#),
            .reconnecting(attempt: 2, max: 8, delayMs: 2000))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"reconnected"}"#), .reconnected)
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"reconnecting","attempt":2,"max":1,"delayMs":2000}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"reconnecting","attempt":2}"#))
    }

    func testEvents() {
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"connecting"}"#), .connecting)
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"connected","width":2560,"height":1440}"#),
                       .connected(width: 2560, height: 1440))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"disconnected"}"#), .disconnected)
        XCTAssertEqual(
            FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"exit","code":132,"tag":"AUTH_FAILURE","message":"bad \"pw\"\n"}"#),
            .exit(code: 132, tag: "AUTH_FAILURE", message: "bad \"pw\"\n"))
        XCTAssertEqual(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"exit","code":141,"tag":"","message":""}"#),
                       .exit(code: 141, tag: nil, message: nil))
    }

    func testNonEventsAndMalformedLines() {
        XCTAssertNil(FreeRDPEventParser.parse("[11:45:46:772] [INFO][com.freerdp] - hello"))
        XCTAssertNil(FreeRDPEventParser.parse("@@SOLEIL_EVENT@@ {broken"))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"teleport"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":2,"type":"connecting"}"#))
        XCTAssertNil(FreeRDPEventParser.parse(#"@@SOLEIL_EVENT@@ {"v":1,"type":"exit"}"#))
        XCTAssertTrue(FreeRDPEventParser.isEventLine("@@SOLEIL_EVENT@@ {broken"))
        XCTAssertFalse(FreeRDPEventParser.isEventLine(" @@SOLEIL_EVENT@@"))
    }
}

final class SessionInputStatusTests: XCTestCase {
    private let chinese = EngineInputSource(ascii: false, shortLabel: "中", name: "简体拼音")
    private let english = EngineInputSource(ascii: true, shortLabel: "英", name: "ABC")

    func testInputSourceAppliesOnlyToConnectedTextMode() {
        var status = SessionInputStatus()
        status.consume(.connecting)
        status.consume(.keyboardMode(mode: .text, reason: nil))
        status.consume(.inputSource(chinese))
        XCTAssertNil(status.presentation)

        status.consume(.connected(width: nil, height: nil))
        XCTAssertEqual(status.presentation, .local(nil))
        status.consume(.inputSource(chinese))
        XCTAssertEqual(status.presentation, .local(chinese))
        status.consume(.keyboardMode(mode: .text, reason: nil))
        XCTAssertEqual(status.presentation, .local(chinese))

        status.consume(.keyboardMode(mode: .scancode, reason: .serverNoUnicode))
        status.consume(.inputSource(english))
        XCTAssertEqual(status.presentation, .remoteKeys)
        XCTAssertEqual(status.keyboardMode?.fallback, .serverNoUnicode)
        status.consume(.keyboardMode(mode: .text, reason: nil))
        XCTAssertEqual(status.presentation, .local(nil))
        status.consume(.inputSource(english))
        XCTAssertEqual(status.presentation, .local(english))
    }

    func testReconnectWaitsForFreshInputSourceAndDisconnectClearsMode() {
        var status = SessionInputStatus()
        status.consume(.connected(width: nil, height: nil))
        XCTAssertNil(status.presentation)
        status.consume(.keyboardMode(mode: .text, reason: nil))
        status.consume(.inputSource(chinese))
        status.consume(.reconnecting(attempt: 1, max: 2, delayMs: 100))
        status.consume(.inputSource(english))
        XCTAssertNil(status.presentation)
        status.consume(.reconnected)
        XCTAssertEqual(status.presentation, .local(nil))
        status.consume(.inputSource(english))
        XCTAssertEqual(status.presentation, .local(english))

        status.consume(.disconnected)
        XCTAssertNil(status.presentation)
        XCTAssertNil(status.keyboardMode)
        status.consume(.connected(width: nil, height: nil))
        XCTAssertNil(status.presentation)
    }
}

final class ExitCodeCatalogTests: XCTestCase {
    private func error(_ code: Int, tag: String? = nil) -> SessionError? {
        ExitCodeCatalog.error(for: SessionOutcome(code: code, tag: tag), endpoint: "mini.local:3389")
    }

    func testNormalEndsAreSilent() {
        for code in [0, 1, 2, 11, 145] {
            XCTAssertNil(error(code), "\(code)")
        }
    }

    func testAuthenticationFailuresAskForPassword() {
        for code in [132, 134, 154, 159, 10] {
            XCTAssertEqual(error(code)?.action, .reenterPassword, "\(code)")
        }
        XCTAssertEqual(error(132)?.title, "用户名或密码错误")
    }

    func testConnectionFailuresPointAtTheEndpoint() {
        for code in [131, 141, 147] {
            let e = error(code)
            XCTAssertEqual(e?.action, .editConnection)
            XCTAssertEqual(e?.title, "无法连接到 mini.local:3389")
        }
        XCTAssertEqual(error(140)?.title, "找不到主机")
    }

    func testTLSFailureOffersCertificatePrompt() {
        XCTAssertEqual(error(143)?.action, .certificatePrompt)
    }

    func testTagsFallBackToCatalog() {
        XCTAssertEqual(error(141)?.tag, "CONNECT_FAILED")
        XCTAssertEqual(error(141, tag: "FROM_EVENT")?.tag, "FROM_EVENT")
        XCTAssertEqual(ExitCodeCatalog.tag(for: 161), "CONNECT_HYBRID_REQUIRED_BY_SERVER")
        XCTAssertNil(ExitCodeCatalog.tag(for: 77))
    }

    func testRDPProtocolRange() {
        let e = error(45)
        XCTAssertEqual(e?.title, "服务端结束了会话")
        XCTAssertEqual(e?.action, .retry)
    }

    func testUnknownCode() {
        let e = error(250)
        XCTAssertEqual(e?.title, "连接异常结束")
        XCTAssertTrue(e?.detail.contains("250") ?? false)
    }

    func testSignals() {
        let crash = ExitCodeCatalog.error(for: SessionOutcome(code: 11, terminatedBySignal: true), endpoint: "x")
        XCTAssertEqual(crash?.title, "会话引擎意外退出")
        let quit = ExitCodeCatalog.error(for: SessionOutcome(code: 15, terminatedBySignal: true, terminatedByUser: true),
                                         endpoint: "x")
        XCTAssertNil(quit)
    }

    /// App-initiated disconnect: FreeRDP catches SIGTERM and exits with 145, but any
    /// code is silent once Soleil asked the engine to stop.
    func testUserRequestedStopIsSilent() {
        for code in [145, 131, 147, 255] {
            XCTAssertNil(ExitCodeCatalog.error(for: SessionOutcome(code: code, terminatedByUser: true), endpoint: "x"),
                         "code \(code)")
        }
        XCTAssertNotNil(ExitCodeCatalog.error(for: SessionOutcome(code: 131), endpoint: "x"))
    }

    func testExitOneBeforeConnectingIsAFailedStartNotASilentEnd() throws {
        // The bundled engine reported events but never connected, then exited with 1.
        let early = SessionOutcome(code: 1, message: "transport closed", sawEvents: true, didConnect: false)
        XCTAssertNil(ExitCodeCatalog.error(for: early, endpoint: "pc:3389"), "the catalog alone stays silent")
        let failure = try XCTUnwrap(ExitCodeCatalog.startupFailure(for: early, neverStarted: false, stuckAt: "登录"))
        XCTAssertEqual(failure.action, .retry)
        XCTAssertTrue(failure.detail.contains("登录"))
        XCTAssertEqual(failure.engineMessage, "transport closed")
        // An engine without events that exits while still launching.
        let silent = SessionOutcome(code: 1)
        XCTAssertNotNil(ExitCodeCatalog.startupFailure(for: silent, neverStarted: true, stuckAt: nil))
        // A normal end of a session that was up, a user disconnect, and an old engine already shown running.
        XCTAssertNil(ExitCodeCatalog.startupFailure(
            for: SessionOutcome(code: 1, sawEvents: true, didConnect: true), neverStarted: false, stuckAt: nil))
        XCTAssertNil(ExitCodeCatalog.startupFailure(
            for: SessionOutcome(code: 1, terminatedByUser: true, sawEvents: true), neverStarted: true, stuckAt: nil))
        XCTAssertNil(ExitCodeCatalog.startupFailure(for: silent, neverStarted: false, stuckAt: nil))
        XCTAssertNil(ExitCodeCatalog.startupFailure(
            for: SessionOutcome(code: 0, sawEvents: true), neverStarted: true, stuckAt: nil))
    }
}

final class LineBufferTests: XCTestCase {
    func testLineAccumulator() {
        var acc = LineAccumulator()
        XCTAssertEqual(acc.append(Data("ab".utf8)), [])
        XCTAssertEqual(acc.append(Data("c\nde\r\nf".utf8)), ["abc", "de"])
        XCTAssertEqual(acc.append(Data("\n\n".utf8)), ["f", ""])
        XCTAssertEqual(acc.flush(), [])
        XCTAssertEqual(acc.append(Data("tail".utf8)), [])
        XCTAssertEqual(acc.flush(), ["tail"])
    }

    func testLineAccumulatorCapsVeryLongLines() {
        var acc = LineAccumulator()
        let lines = acc.append(Data(repeating: 0x41, count: LineAccumulator.maxLineLength + 1))
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(acc.flush(), [])
    }

    func testSensitiveLineAccumulatorDiscardsAnOversizedLineAcrossReads() {
        var accumulator = LineAccumulator(discardOversizedLines: true)
        XCTAssertEqual(accumulator.append(Data(repeating: 0x41, count: LineAccumulator.maxLineLength)), [])
        XCTAssertEqual(accumulator.append(Data("CAN".utf8)), [])
        XCTAssertEqual(accumulator.append(Data("ARY\nnext line\n".utf8)), ["next line"])
        XCTAssertEqual(accumulator.append(Data((String(repeating: "a", count: LineAccumulator.maxLineLength + 1)
            + "\nlast line\n").utf8)), ["last line"])
        XCTAssertEqual(accumulator.flush(), [])
    }

    func testRingBuffer() {
        var ring = RingBuffer<Int>(capacity: 3)
        XCTAssertEqual(ring.elements, [])
        ring.append(1); ring.append(2)
        XCTAssertEqual(ring.elements, [1, 2])
        ring.append(3); ring.append(4); ring.append(5)
        XCTAssertEqual(ring.elements, [3, 4, 5])
        ring.append(6); ring.append(7); ring.append(8)
        XCTAssertEqual(ring.elements, [6, 7, 8])
    }
}

final class ValidationTests: XCTestCase {
    func testValidProfile() {
        let p = ConnectionProfile(name: "a", host: "h", username: "u")
        XCTAssertEqual(p.validationIssues(), [])
    }

    func testIssues() {
        var p = ConnectionProfile(name: " ", host: "", port: 0, username: "")
        XCTAssertEqual(p.validationIssues(), [.emptyName, .emptyHost, .invalidPort, .emptyUsername])
        p = ConnectionProfile(name: "a", host: "bad host", port: 70000, username: "u", resolution: .fixed(100, 100))
        XCTAssertEqual(p.validationIssues(), [.invalidHost, .invalidPort, .invalidResolution])
        p = ConnectionProfile(name: "a\n", host: "h", username: "u")
        XCTAssertEqual(p.validationIssues(), [.containsNewline(field: "显示名称")])
        p = ConnectionProfile(name: "a", host: "h/x", username: "u")
        XCTAssertEqual(p.validationIssues(), [.invalidHost])
        p = ConnectionProfile(name: "a", host: "h", username: "u", display: DisplayOptions(desktopScalePercent: 50))
        XCTAssertEqual(p.validationIssues(), [.invalidDesktopScale])
    }

    func testMatchScreenIgnoresStoredSize() {
        let p = ConnectionProfile(name: "a", host: "h", username: "u",
                                  resolution: ResolutionOption(mode: .matchScreen, width: 1, height: 1))
        XCTAssertTrue(p.isValid)
    }
}
