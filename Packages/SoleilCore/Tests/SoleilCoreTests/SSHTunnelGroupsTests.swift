import XCTest
@testable import SoleilCore

final class SSHTunnelGroupsTests: XCTestCase {
    private func tunnel(_ name: String, group: String, host: String = "h") -> SSHTunnelDefinition {
        SSHTunnelDefinition(name: name, group: group, host: host, listenPort: 8080)
    }

    func testNamedGroupsFirstUngroupedLast() {
        let groups = SSHTunnelGroups.grouped([
            tunnel("a", group: ""), tunnel("b", group: "实验室"), tunnel("c", group: "家里"),
            tunnel("d", group: " 实验室 "),
        ])
        XCTAssertEqual(groups.map(\.name), ["家里", "实验室", ""])
        XCTAssertEqual(groups[1].tunnels.map(\.name), ["b", "d"])
        XCTAssertEqual(groups.last?.title, "未分组")
    }

    func testMembersSortedByHostThenName() {
        let groups = SSHTunnelGroups.grouped([
            tunnel("z", group: "g", host: "alpha"), tunnel("b", group: "g", host: "beta"), tunnel("a", group: "g", host: "beta"),
        ])
        XCTAssertEqual(groups[0].tunnels.map(\.name), ["z", "a", "b"])
    }

    func testNormalizedNames() {
        XCTAssertEqual(SSHTunnelGroups.normalized("  a\nb  "), "a b")
        XCTAssertEqual(SSHTunnelGroups.normalized(String(repeating: "x", count: 60)).count, 40)
        XCTAssertEqual(SSHTunnelGroups.names([tunnel("a", group: "b"), tunnel("c", group: ""), tunnel("d", group: "a")]), ["a", "b"])
    }

    func testGroupSurvivesCodingAndOldFilesDecode() throws {
        let saved = try JSONEncoder().encode([tunnel("a", group: "实验室")])
        XCTAssertEqual(try JSONDecoder().decode([SSHTunnelDefinition].self, from: saved).first?.group, "实验室")
        let old = #"[{"id":"\#(UUID().uuidString)","host":"h","kind":"local","listenPort":8080}]"#
        XCTAssertEqual(try JSONDecoder().decode([SSHTunnelDefinition].self, from: Data(old.utf8)).first?.group, "")
    }

    func testLongGroupNameIsAnIssue() {
        var t = tunnel("a", group: String(repeating: "x", count: 41))
        t.targetPort = 1
        XCTAssertTrue(t.validationIssues().contains("分组名太长或含换行"))
    }
}
