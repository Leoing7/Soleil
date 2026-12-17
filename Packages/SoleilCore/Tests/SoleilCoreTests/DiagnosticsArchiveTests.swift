import XCTest
@testable import SoleilCore

final class DiagnosticsArchiveTests: XCTestCase {
    private let rdpSecret = "RDP_CANARY_do_not_export_7cB"
    private let sshSecret = "SSH_CANARY_do_not_export_13a"

    @MainActor
    func testZIPInBothModesHasNoSecretsAndHiddenModeAliasesEndpoints() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let log = directory.appendingPathComponent("archive.host.example-userfictional.log")
        let tunnel = directory.appendingPathComponent("archive.host.example-userfictional.tunnel.log")
        let meta = DiagnosticArchiveMetadata(appVersion: "0.1.0", engineVersion: "3.33.1",
            model: "Macmini9,1", engineSource: .custom, retentionDays: 30, reachabilityEnabled: true)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let time = try XCTUnwrap(calendar.date(from: DateComponents(year: 2025, month: 11, day: 28, hour: 0, minute: 15)))
        var profile = ConnectionProfile(name: rdpSecret, host: "198.51.100.24", username: "userfictional",
            tunnel: SSHTunnelOptions(enabled: true, host: "archive.host.example", username: "userfictional",
                identityFile: "/Users/privatehome/\(sshSecret)"),
            wake: WakeOptions(mac: "02:11:22:33:44:55"), extraArguments: "/p:\(rdpSecret)")
        profile.wake.sshCommand = sshSecret
        try """
        [00:12:34:345] [12:3] [ERROR][com.freerdp.core.transport] RDP \(rdpSecret) 198.51.100.24
        @@SOLEIL_EVENT@@ {"v":1,"type":"exit","code":132,"tag":"\(rdpSecret)","message":"\(rdpSecret)"}
        @@SOLEIL_EVENT@@ {"v":1,"type":"drop","paths":["/Users/privatehome/\(sshSecret)"]}
        uncertified raw log string \(rdpSecret)
        """.write(to: log, atomically: true, encoding: .utf8)
        try """
        \(DiagnosticsArchive.stamp(time)) debug1: Connecting to archive.host.example [198.51.100.24] port 22
        \(DiagnosticsArchive.stamp(time)) Connection timed out for userfictional \(sshSecret)
        secret SSH input \(sshSecret)
        """.write(to: tunnel, atomically: true, encoding: .utf8)

        var stats = EngineStats(t: 1)
        stats.cmds = [rdpSecret: 9, "avc420": 2]
        stats.ch = [sshSecret: [1, 2], "rdpgfx": [7, 8]]
        var network = NetworkMetrics(available: true)
        network.interfaceName = "/Users/privatehome/\(rdpSecret)"
        let records: [MetricsRecord] = [.sample(MetricsSample(time: time, engine: stats, network: network)),
                             .event(MetricsEvent(time: time, kind: .marker, detail: sshSecret))]
        let input = DiagnosticArchiveInput(profile: profile, records: records, logURL: log, tunnelLogURL: tunnel, metadata: meta)
        let hidden = try await DiagnosticsArchive.export(input, to: directory, now: time)
        let visible = try await DiagnosticsArchive.export(input, to: directory, hideAddresses: false, now: time)
        XCTAssertEqual(hidden.lastPathComponent, "Soleil-Diagnostics-2025-11-28.zip")
        XCTAssertTrue(visible.lastPathComponent.hasSuffix(" (2).zip"))
        let files = ["summary.md", "metrics.jsonl", "summary.json", "session.log", "tunnel.log",
                     "system-network.log", "buildconfig.txt", "settings.json"]
        let unzip = URL(fileURLWithPath: "/usr/bin/unzip")
        for archive in [hidden, visible] {
            let attributes = try FileManager.default.attributesOfItem(atPath: archive.path)
            XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
            for file in files {
                let result = await DiagnosticProcess.run(unzip, ["-p", archive.path, file])
                let contents = try XCTUnwrap(result)
                XCTAssertEqual(contents.status, 0, file)
                for secret in [rdpSecret, sshSecret, "/Users/privatehome"] {
                    XCTAssertFalse(contents.text.contains(secret), file)
                }
                if archive == hidden {
                    for identity in ["198.51.100.24", "archive.host.example", "userfictional", "02:11:22:33:44:55"] {
                        XCTAssertFalse(contents.text.contains(identity), file)
                    }
                }
                if file == "summary.md", archive == hidden {
                    XCTAssertEqual(contents.text.components(separatedBy: "user-1").count - 1, 2)
                    XCTAssertTrue(contents.text.contains("ipv4-1"))
                    XCTAssertTrue(contents.text.contains("host-1"))
                    XCTAssertTrue(contents.text.contains("mac-1"))
                    XCTAssertTrue(contents.text.contains("SSH 报告超时或连接重置"))
                }
                if file == "summary.md", archive == visible {
                    XCTAssertTrue(contents.text.contains("198.51.100.24"))
                    XCTAssertTrue(contents.text.contains("archive.host.example"))
                }
                if file == "tunnel.log" {
                    XCTAssertTrue(contents.text.contains("\(DiagnosticsArchive.stamp(time)) ssh-timeout"))
                }
            }
        }
    }

    func testHiddenExportReplacesArbitraryRouteLabelAndConfiguredAddress() throws {
        var profile = ConnectionProfile(name: "Device", host: "legacy.example", username: "userfictional")
        let route = Route(name: "Studio private label [home]", host: "alternate.example")
        profile.routes = [route]
        let session = MetricsSessionReference(profileID: profile.id, route: .direct, routeName: route.name, routeID: route.id)
        let metadata = DiagnosticArchiveMetadata(appVersion: "0.1.0", engineVersion: "3.33.1",
            model: "Macmini9,1", engineSource: .custom, retentionDays: 30, reachabilityEnabled: true)
        let input = DiagnosticArchiveInput(profile: profile, session: session, metadata: metadata)
        let hidden = try DiagnosticsArchive.artifacts(input, hideAddresses: true, now: Date())
        for data in hidden.values {
            let text = String(decoding: data, as: UTF8.self)
            XCTAssertFalse(text.contains(route.name))
            XCTAssertFalse(text.contains(route.host))
        }
        let summary = String(decoding: try XCTUnwrap(hidden["summary.json"]), as: UTF8.self)
        let markdown = String(decoding: try XCTUnwrap(hidden["summary.md"]), as: UTF8.self)
        XCTAssertTrue(summary.contains("route-1"))
        XCTAssertTrue(markdown.contains("route-1"))
        let visible = try DiagnosticsArchive.artifacts(input, hideAddresses: false, now: Date())
        let shown = String(decoding: try XCTUnwrap(visible["summary.json"]), as: UTF8.self)
        XCTAssertTrue(shown.contains(route.name))
    }

    func testSystemLogsOnlyProjectMatchingSessionInterfacesAndNumericEndpoints() throws {
        let time = Date(timeIntervalSince1970: 1_800_000_000)
        let stamp = DiagnosticsArchive.stamp(time)
        let p = ConnectionProfile(host: "192.0.2.12", port: 3389)
        var network = NetworkMetrics(available: true)
        network.interfaceName = "en5"
        let logs = """
        {"timestamp":"\(stamp)","processImagePath":"/usr/libexec/configd","eventMessage":"en5 link down SECRET-1"}
        {"timestamp":"\(stamp)","processImagePath":"/usr/libexec/configd","eventMessage":"en6 link down SECRET-2"}
        {"timestamp":"\(stamp)","processImagePath":"/kernel","eventMessage":"tcp_connection_summary 192.0.2.12:3389 SECRET-3"}
        {"timestamp":"\(stamp)","processImagePath":"/kernel","eventMessage":"tcp_connection_summary 192.0.2.120:3389 SECRET-4"}
        """
        let result = SystemNetworkDiagnostics.project(logs, for: p, records: [
            .sample(MetricsSample(time: time, network: network)),
        ], in: time...time)
        XCTAssertEqual(result.lines, ["\(stamp) configd en5 offline", "\(stamp) kernel tcp_connection_summary"])
        XCTAssertEqual(result.events, [.event(MetricsEvent(time: time, kind: .networkChange, detail: "offline"))])
    }
}
