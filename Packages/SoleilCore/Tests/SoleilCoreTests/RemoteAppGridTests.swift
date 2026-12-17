import XCTest
@testable import SoleilCore

final class RemoteAppGridTests: XCTestCase {
    private let programs = [
        RemoteApp(name: "字符映射表", program: "charmap.exe"),
        RemoteApp(name: "Éditeur", program: "edit.exe"),
        RemoteApp(name: "系统信息", program: "msinfo32.exe"),
        RemoteApp(name: "", program: #"C:\Tools\Viewer.exe"#),
        RemoteApp(name: "报告工具", program: "report.exe"),
    ]

    func testFilterMatchesDisplayNamesAndKeepsOrder() {
        XCTAssertEqual(RemoteAppGridSelection.filter(programs, query: " "), programs)
        XCTAssertEqual(RemoteAppGridSelection.filter(programs, query: " 信息 "), [programs[2]])
        XCTAssertEqual(RemoteAppGridSelection.filter(programs, query: "editeur"), [programs[1]])
        XCTAssertEqual(RemoteAppGridSelection.filter(programs, query: "viewer"), [programs[3]])
        XCTAssertTrue(RemoteAppGridSelection.filter(programs, query: "charmap").isEmpty)
    }

    func testSearchKeysAreLeftToTheInputMethodDuringComposition() {
        XCTAssertFalse(RemoteAppGridSelection.handlesSearchKeys(hasMarkedText: true))
        XCTAssertTrue(RemoteAppGridSelection.handlesSearchKeys(hasMarkedText: false))
    }

    func testKeyboardNavigationClampsAndAdaptsToColumnCount() {
        func move(_ direction: RemoteAppGridSelection.Direction, from index: Int?, columns: Int = 3) -> UUID? {
            RemoteAppGridSelection.move(direction, from: index.map { programs[$0].id },
                                        in: programs, columns: columns)
        }
        XCTAssertEqual(move(.down, from: nil), programs[0].id)
        XCTAssertEqual(move(.left, from: 0), programs[0].id)
        XCTAssertEqual(move(.right, from: 4), programs[4].id)
        XCTAssertEqual(move(.up, from: 4), programs[1].id)
        XCTAssertEqual(move(.down, from: 1), programs[4].id)
        XCTAssertEqual(move(.down, from: 2), programs[4].id)
        XCTAssertEqual(move(.down, from: 4), programs[4].id)
        XCTAssertEqual(move(.down, from: 0, columns: 2), programs[2].id)
        XCTAssertNil(RemoteAppGridSelection.move(.down, from: programs[0].id, in: [], columns: 2))
    }

    func testRunningProgramsUseVisibleWindowsAndPreferTheRoot() {
        var windows = RemoteAppWindows()
        let aliases = RemoteApp(name: "报告工具", program: "launcher.exe", windowAppIDs: ["sample.report"])
        windows.update(.init(id: 9, owner: nil, appID: "Sample.Report", imageName: "",
                             title: "Report", visible: true))
        windows.update(.init(id: 1, owner: 9, appID: "", imageName: "",
                             title: "Dialog", visible: true))
        windows.update(.init(id: 11, owner: nil, appID: "", imageName: "charmap.exe",
                             title: "Characters", visible: true))
        windows.update(.init(id: 12, owner: nil, appID: "", imageName: "msinfo32.exe",
                             title: "System", visible: false))

        let running = Set((programs + [aliases]).filter { windows.activationWindow(for: $0) != nil }.map(\.id))
        XCTAssertEqual(running, [programs[0].id, aliases.id])
        XCTAssertEqual(windows.activationWindow(for: aliases)?.id, 9)
        windows.remove(9)
        XCTAssertNil(windows.activationWindow(for: aliases))
    }

    func testScanKeepsLegacyIconAndDropsOversizedPayload() throws {
        let png = Data([137, 80, 78, 71])
        let maximum = Data(repeating: 0xbb, count: RemoteAppScan.maximumIconSize)
        let oversized = Data(repeating: 0xaa, count: 64 * 1024 + 1)
        let listing = try XCTUnwrap(RemoteAppCatalog.parse("""
            SOLEIL-APPS-V2
            app\tLegacy\tlegacy\tlegacy.exe\t\(png.base64EncodedString())
            app\tMaximum\tmaximum\tmaximum.exe\t\(maximum.base64EncodedString())
            app\tOversized\toversized\toversized.exe\t\(oversized.base64EncodedString())
            SOLEIL-APPS-END
            """))
        XCTAssertEqual(listing.apps.map(\.icon), [png, maximum, nil])
        XCTAssertTrue(RemoteAppScan.script.contains(#"Png('shell:AppsFolder\' + $row.Id, 96)"#))
        XCTAssertTrue(RemoteAppScan.script.contains("new Bitmap(96, 96"))
    }

    func testPresentedLauncherSurvivesConnectionPhaseChanges() {
        let phases: [RemoteAppGridSelection.CardPhase] = [.idle, .connecting, .connected, .idle]
        for phase in phases {
            XCTAssertTrue(RemoteAppGridSelection.showsLauncher(
                phase: phase, cardControlsVisible: false, isPresented: true))
        }
        XCTAssertFalse(RemoteAppGridSelection.showsLauncher(
            phase: .connecting, cardControlsVisible: true, isPresented: false))
        XCTAssertFalse(RemoteAppGridSelection.showsLauncher(
            phase: .idle, cardControlsVisible: false, isPresented: false))
        XCTAssertTrue(RemoteAppGridSelection.showsLauncher(
            phase: .idle, cardControlsVisible: true, isPresented: false))
        XCTAssertTrue(RemoteAppGridSelection.showsLauncher(
            phase: .connected, cardControlsVisible: false, isPresented: false))
    }

    func testScanAtMaximumResultSizeKeepsEveryProgramNameWhenIconsRunOut() throws {
        let script = RemoteAppScan.script
        let reservation = try XCTUnwrap(script.range(
            of: "$remainingIconBytes -= $utf8.GetByteCount($prefix) + $utf8.GetByteCount($suffix) + 1"))
        let rendering = try XCTUnwrap(script.range(of: "foreach ($row in $rows)"))
        XCTAssertLessThan(reservation.upperBound, rendering.lowerBound)
        XCTAssertTrue(script.contains("$remainingIconBytes = \(RemoteAppScan.maximumResultSize) -"))
        XCTAssertTrue(script.contains("if ($candidate.Length -le $remainingIconBytes)"))
        XCTAssertTrue(script.contains("$remainingIconBytes -= $icon.Length"))
        XCTAssertTrue(script.contains("$out.Add($row.Prefix + $icon + $row.Suffix)"))

        let names = (0..<210).map { "程序 " + String(format: "%03d", $0) }
        let header = "SOLEIL-APPS-V2\n"
        let footer = "SOLEIL-APPS-END\n"
        let suffix = "\t\t\n"
        let prefixes = names.enumerated().map { index, name in "app\t\(name)\tid-\(index)\ttool.exe\t" }
        let icon = Data(repeating: 0xa5, count: RemoteAppScan.maximumIconSize).base64EncodedString()
        let bytesWithoutIcons = header.utf8.count + footer.utf8.count + prefixes.reduce(0) {
            $0 + $1.utf8.count + suffix.utf8.count
        }
        let remaining = RemoteAppScan.maximumResultSize - bytesWithoutIcons
        let iconCount = remaining / icon.utf8.count
        XCTAssertLessThan(iconCount, names.count)
        let rows = prefixes.enumerated().map { index, prefix in prefix + (index < iconCount ? icon : "") + suffix }
        let padding = remaining - iconCount * icon.utf8.count
        let data = Data((header + rows.joined() + String(repeating: "\n", count: padding) + footer).utf8)
        XCTAssertEqual(data.count, RemoteAppScan.maximumResultSize)

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        try Data().write(to: folder.appendingPathComponent(RemoteAppScan.doneName))
        let result = folder.appendingPathComponent(RemoteAppScan.resultName)
        try data.write(to: result)
        guard case let .listing(listing, _) = RemoteAppScan.outcome(in: folder) else {
            return XCTFail("The size limit must accept a complete bounded scan")
        }
        XCTAssertEqual(listing.apps.map(\.name), names)
        XCTAssertEqual(listing.apps.count(where: { $0.icon != nil }), iconCount)
        try (data + Data([10])).write(to: result)
        guard case .failed = RemoteAppScan.outcome(in: folder) else {
            return XCTFail("Oversized scan data must still be rejected")
        }
    }

}
