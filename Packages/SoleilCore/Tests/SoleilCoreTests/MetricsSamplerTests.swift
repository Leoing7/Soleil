import Darwin
import Foundation
import XCTest
@testable import SoleilCore

@MainActor
final class MetricsSamplerTests: XCTestCase {
    func testLocalProcessMemoryAndCPUReadings() async throws {
        let process = getpid()
        let sampler = LocalMetricsSampler()
        let id = UUID()
        let first = await sampler.sample(for: id, enginePID: process)
        XCTAssertNil(first.engineProcess?.cpuPercent)
        XCTAssertGreaterThan(first.engineProcess?.memoryBytes ?? 0, 0)
        XCTAssertNotNil(first.network)
        XCTAssertNotNil(first.thermal)
        XCTAssertNotNil(first.lowPowerMode)
        let second = await sampler.sample(for: id, enginePID: process)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(second.engineProcess?.cpuPercent), 0)
        let gone = await sampler.sample(for: id, enginePID: -1)
        XCTAssertNil(gone.engineProcess)
    }

    func testParsesDarwinLinuxAndUnsupportedOutput() async throws {
        let mac = try XCTUnwrap(RemoteLoadSampler.parse("""
            SOLEIL-METRICS-V1 Darwin
            load { 1.80 1.98 2.00 }
            memory 31.0
            cpu 100 80
            service 12.4 53000
            """))
        XCTAssertEqual(mac.metrics.loadAverage, 1.8)
        XCTAssertEqual(mac.metrics.memoryPressurePercent, 31)
        XCTAssertEqual(mac.metrics.service, ProcessMetrics(cpuPercent: 12.4, memoryBytes: 53_000 * 1_024))
        let linux = try XCTUnwrap(RemoteLoadSampler.parse("""
            SOLEIL-METRICS-V1 Linux
            load 12.33
            cpu 300 100
            memory 40.1
            """))
        XCTAssertEqual(linux.metrics.loadAverage, 12.33)
        XCTAssertEqual(try XCTUnwrap(linux.cpu?.usage(since: mac.cpu)), 90)
        XCTAssertNil(mac.cpu?.usage(since: linux.cpu))
        XCTAssertEqual(RemoteLoadSampler.parse("SOLEIL-METRICS-V1 Windows_NT")?.availability, .unsupported)
        XCTAssertNil(RemoteLoadSampler.parse("arbitrary response"))
        XCTAssertNil(RemoteLoadSampler.parse("SOLEIL-METRICS-V1 Linux\ncpu 100 corrupt 80"))
    }

    func testOnlyAuthenticatedConfiguredEndpointCanRunFixedCommand() async throws {
        var profile = ConnectionProfile(host: "rdp.test")
        XCTAssertNil(RemoteLoadSampler.arguments(for: profile, controlPath: nil))
        profile.tunnel = SSHTunnelOptions(enabled: true, host: "ssh.test", username: "remote", authentication: .password)
        XCTAssertNil(RemoteLoadSampler.arguments(for: profile, controlPath: nil))
        let reused = try XCTUnwrap(RemoteLoadSampler.arguments(for: profile, controlPath: "/tmp/ssh/c"))
        XCTAssertTrue(reused.contains("BatchMode=yes"))
        XCTAssertTrue(reused.contains("ProxyCommand=/usr/bin/false"))
        XCTAssertTrue(reused.contains("PasswordAuthentication=no"))
        XCTAssertFalse(reused.contains("rdp.test"))
        XCTAssertEqual(reused.dropLast().suffix(2), ["--", "ssh.test"])
        profile.tunnel.authentication = .key
        profile.tunnel.identityFile = "/tmp/test-key"
        profile.tunnel.enabled = false
        profile.diagnostics.remoteProcessName = "xrdp-sesman"
        let direct = try XCTUnwrap(RemoteLoadSampler.arguments(for: profile, controlPath: nil))
        XCTAssertEqual(direct.last?.hasPrefix("/bin/sh -c "), true)
        XCTAssertEqual(direct.last?.contains("xrdp-sesman"), true)
        XCTAssertTrue(direct.contains("StrictHostKeyChecking=yes"))
        XCTAssertTrue(direct.contains("/tmp/test-key"))
        profile.tunnel.jumpHosts = "proxy.test"
        XCTAssertNil(RemoteLoadSampler.arguments(for: profile, controlPath: nil))
    }

    func testInvalidProcessNameFailsClosed() async {
        var profile = ConnectionProfile(host: "rdp.test")
        profile.tunnel = SSHTunnelOptions(enabled: true, host: "ssh.test")
        for invalid in ["-xrdp", "$(test)", "tool;exec", "bad/name", "bad name", "☃", String(repeating: "a", count: 65)] {
            profile.diagnostics.remoteProcessName = invalid
            XCTAssertFalse(RemoteLoadSampler.isValidProcessName(invalid))
            XCTAssertNil(RemoteLoadSampler.arguments(for: profile, controlPath: "/tmp/ssh/c"))
            XCTAssertTrue(profile.validationIssues().contains(.invalidRemoteProcessName))
        }
        for allowed in ["", "ProRDP", "xrdp-sesman", "server_v1.0", "_service"] {
            XCTAssertTrue(RemoteLoadSampler.isValidProcessName(allowed))
        }
    }

    func testEngineLogShapingPreservesCategoryAndDiscardsMessage() async {
        let date = Date(timeIntervalSince1970: 900)
        let line = "[12:05:14:114] [832:0000fa51] [ERROR][com.freerdp.core.transport] - [read]: token-that-is-never-stored"
        XCTAssertEqual(EngineDiagnosticEvent.parse(line, time: date),
                       MetricsEvent(time: date, kind: .error, detail: "transport"))
        let warning = "[WARN][com.freerdp.codec] message"
        XCTAssertEqual(EngineDiagnosticEvent.parse(warning, time: date),
                       MetricsEvent(time: date, kind: .warning, detail: "graphics"))
        XCTAssertNil(EngineDiagnosticEvent.parse("[INFO][com.freerdp.core] not an error"))
        XCTAssertNil(EngineDiagnosticEvent.parse("application text says [WARN][com.freerdp.core]"))
    }
    func testSessionDiagnosticsStreamFinishesAndKeepsOnlyStructuredWarnings() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let executable = directory.appendingPathComponent("metrics-engine")
        let script = #"""
        #!/bin/sh
        cat >/dev/null
        for duplicate in 1 2 3 4 5 6 7 8 9 10 11 12; do
            printf '%s\n' '[WARN][com.freerdp.core.transport] local-secret'
        done
        printf '%s\n' '[ERROR][com.freerdp.codec] local-secret' >&2
        """#
        try Data(script.utf8).write(to: executable)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: executable.path)
        let session = try SDLFreeRDPEngine(executableURL: executable)
            .start(SessionLaunchRequest(arguments: ["/v:localhost"], logHeader: "", logFileURL: nil))
        var warnings: [MetricsEvent] = []
        for await warning in session.diagnosticLogs { warnings.append(warning) }
        XCTAssertEqual(warnings.filter { $0.kind == .warning }.count, 10)
        XCTAssertEqual(warnings.filter { $0.kind == .error }.count, 1)
        XCTAssertEqual(Set(warnings.compactMap(\.detail)), ["transport", "graphics"])
    }

}
