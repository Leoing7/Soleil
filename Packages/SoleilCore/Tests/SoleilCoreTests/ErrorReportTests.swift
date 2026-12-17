import XCTest
@testable import SoleilCore

final class ErrorReportTests: XCTestCase {
    private let error = SessionError(code: 141, tag: "CONNECT_FAILED", title: "无法连接到 192.0.2.10:3389",
                                     detail: "网络不通、主机未开机，或端口未开放。", action: .editConnection,
                                     engineMessage: "connect failed")

    func testReportHasCodeTagMessageConclusionAndLastFiftyLines() {
        let finding = DiagnosticFinding(id: .noResponse, severity: .critical, title: "远程主机没有响应",
                                        detail: "5 秒内没有收到数据。", evidence: [], suggestion: "检查远程主机是否开机。")
        let log = (1...80).map { "line \($0)" }
        let text = ErrorReport.text(device: "书房台式机", error: error, finding: finding, logTail: log)
        XCTAssertTrue(text.hasPrefix("Soleil 连接失败：书房台式机\n无法连接到 192.0.2.10:3389"))
        XCTAssertTrue(text.contains("错误码 141 · CONNECT_FAILED"))
        XCTAssertTrue(text.contains("引擎信息：connect failed"))
        XCTAssertTrue(text.contains("结论：远程主机没有响应"))
        XCTAssertTrue(text.contains("建议：检查远程主机是否开机。"))
        XCTAssertTrue(text.contains("会话日志（最后 50 行）："))
        XCTAssertFalse(text.contains("line 30\n"))
        XCTAssertTrue(text.contains("line 31\n"))
        XCTAssertTrue(text.hasSuffix("line 80\n```"))
    }

    func testHeldPasswordsNeverReachTheText() {
        let log = ["[ssh] debug1: Authenticating with hunter2-long", "rdp password Pa55word appears here"]
        let text = ErrorReport.text(device: "Mac", error: error, finding: nil, logTail: log,
                                    hiding: ["Pa55word", "hunter2", "hunter2-long", ""])
        XCTAssertFalse(text.contains("Pa55word"))
        XCTAssertFalse(text.contains("hunter2"))
        XCTAssertTrue(text.contains("Authenticating with \(ErrorReport.hidden)"))
        XCTAssertFalse(text.contains("结论"))
    }

    func testOnlyConnectFailuresCountAsNetwork() {
        XCTAssertTrue(ErrorReport.isNetworkFailure(error))
        for code in [131, 147] {
            XCTAssertTrue(ErrorReport.isNetworkFailure(SessionError(code: code, tag: nil, title: "", detail: "", action: .retry)))
        }
        XCTAssertFalse(ErrorReport.isNetworkFailure(SessionError(code: 132, tag: nil, title: "", detail: "", action: .retry)))
        XCTAssertFalse(ErrorReport.isNetworkFailure(SessionError(code: -1, tag: nil, title: "", detail: "", action: .retry)))
    }
}
