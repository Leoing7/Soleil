import XCTest
@testable import SoleilCore

final class NetworkTuningTests: XCTestCase {
    private var profile: ConnectionProfile {
        ConnectionProfile(name: "Fixture", host: "device.test", username: "user")
    }

    func testScrollAndSocketEnvironmentOnlyExposeEffectiveNonDefaults() {
        let builder = FreeRDPArgBuilder()
        var target = profile
        XCTAssertNil(builder.environment(for: target)[FreeRDPArgBuilder.scrollSpeedVariable])
        XCTAssertNil(builder.environment(for: target)[FreeRDPArgBuilder.rdpQoSVariable])
        target.experience.scrollSpeed = 1.5
        target.experience.networkTuning.rdpInteractiveQoS = true
        XCTAssertEqual(builder.environment(for: target)[FreeRDPArgBuilder.scrollSpeedVariable], "1.5")
        XCTAssertEqual(builder.environment(for: target)[FreeRDPArgBuilder.rdpQoSVariable], "1")
        target.tunnel.enabled = true
        XCTAssertNil(builder.environment(for: target)[FreeRDPArgBuilder.rdpQoSVariable])
        target.experience.scrollSpeed = .infinity
        XCTAssertNil(builder.environment(for: target)[FreeRDPArgBuilder.scrollSpeedVariable])
    }

    func testSSHFlagsApplyOnlyToOptedInTunnelOptions() {
        let tunnel = SSHTunnelOptions(enabled: true, host: "ssh.test", username: "user")
        let base = SSHTunnelCommand.arguments(for: tunnel, localPort: 42_000,
                                              targetHost: "localhost", targetPort: 3389)
        let expected = ["Compression=no", "Ciphers=^aes128-gcm@openssh.com,chacha20-poly1305@openssh.com", "IPQoS=af41"]
        XCTAssertTrue(expected.allSatisfy { !base.contains($0) })
        let profile = NetworkTuningOptions(sshDisableCompression: true, sshPreferLowLatencyCiphers: true,
                                           sshInteractiveQoS: true, rdpInteractiveQoS: true)
        let tuned = SSHTunnelCommand.arguments(for: tunnel, localPort: 42_000,
                                               targetHost: "localhost", targetPort: 3389, networkTuning: profile)
        XCTAssertTrue(expected.allSatisfy { tuned.contains($0) })
        XCTAssertEqual(tuned.last, base.last)
        XCTAssertEqual(tuned.filter { !$0.hasPrefix("Compression=") && !$0.hasPrefix("Ciphers=") &&
                                       !$0.hasPrefix("IPQoS=") }.count, base.count + expected.count)
    }

    func testUDPRequiresBundledCapabilityDirectRouteAndExplicitOptIn() throws {
        var target = profile
        let builder = FreeRDPArgBuilder()
        XCTAssertNil(try builder.previewArguments(for: target).first { $0.contains("multitransport") })
        XCTAssertEqual(try builder.previewArguments(for: target, supportsExperimentalUDP: true).last, "-multitransport")
        target.experience.experimentalUDP = true
        XCTAssertEqual(try builder.previewArguments(for: target, supportsExperimentalUDP: true).last, "/multitransport:udp")
        XCTAssertNil(try builder.previewArguments(for: target).first { $0.contains("multitransport") })

        target.extraArguments = "+multitransport /multitransport:udp /network:auto"
        let forwardedPort = try builder.previewArguments(for: target, tunnelPort: 42_000, supportsExperimentalUDP: true)
        XCTAssertEqual(forwardedPort.filter { $0.contains("multitransport") }, ["-multitransport"])
        target.tunnel.enabled = true
        target.tunnel.host = "ssh.test"
        let configured = try builder.previewArguments(for: target, supportsExperimentalUDP: true)
        XCTAssertEqual(configured.filter { $0.contains("multitransport") }, ["-multitransport"])
        XCTAssertTrue(configured.contains("/network:auto"))
    }

    func testLegacySettingsStayOptedOut() throws {
        let options = try JSONDecoder().decode(ExperienceOptions.self, from: Data("{}".utf8))
        XCTAssertEqual(options.scrollSpeed, 1)
        XCTAssertEqual(options.networkTuning, NetworkTuningOptions())
        XCTAssertFalse(options.experimentalUDP)
    }

    func testMetricTransportIgnoresUnrecognizedText() {
        var engine = EngineStats(t: 1000)
        engine.transport = "fixture-canary"
        let record = MetricsRedaction.record(.sample(MetricsSample(engine: engine)))
        guard case .sample(let sample) = record else { return XCTFail("sample expected") }
        XCTAssertNil(sample.engine?.transport)
        engine.transport = "udp"
        let udp = MetricsRedaction.record(.sample(MetricsSample(engine: engine)))
        guard case .sample(let recognized) = udp else { return XCTFail("sample expected") }
        XCTAssertEqual(recognized.engine?.transport, "udp")
    }

    func testStatsEventCarriesActiveTransport() {
        for value in ["tcp", "udp"] {
            let line = "@@SOLEIL_EVENT@@ {\"v\":1,\"type\":\"stats\",\"t\":1000,\"transport\":\"\(value)\"}"
            guard case .stats(let stats)? = FreeRDPEventParser.parse(line) else { return XCTFail("stats expected") }
            XCTAssertEqual(stats.transport, value)
        }
    }
}
