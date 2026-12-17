import CryptoKit
import Darwin
import XCTest
@testable import SoleilCore

final class ConnectionSpeedTests: XCTestCase {
    func testAdvisorBoundariesAndPriority() throws {
        let boundaries: [(Double, Double, QualityRecommendation.Tier)] = [
            (Double(8).nextDown, 2, .constrained), (8, 2, .standard), (Double(25).nextDown, 3, .standard),
            (25, 39.9, .fast), (25, 40, .standard), (Double(80).nextDown, 2, .fast),
            (80, 4.9, .lan), (80, 5, .fast), (100, 149.9, .standard), (100, 150, .constrained),
        ]
        for (download, rtt, expected) in boundaries {
            let reading = ConnectionSpeedMeasurement(serverRttMilliseconds: rtt, downloadMbps: download)
            XCTAssertEqual(QualityAdvisor.recommend(reading)?.tier, expected, "\(download) / \(rtt)")
        }
        let unstable = ConnectionSpeedMeasurement(latency: LatencyMeasurement(samples: [0, 62.5]), downloadMbps: 160)
        XCTAssertEqual(unstable.latency?.jitterMilliseconds, 50)
        XCTAssertEqual(QualityAdvisor.recommend(unstable)?.tier, .constrained)
        XCTAssertNil(QualityAdvisor.recommend(ConnectionSpeedMeasurement(serverRttMilliseconds: 5)))
        XCTAssertEqual(QualityAdvisor.recommend(ConnectionSpeedMeasurement(serverRttMilliseconds: 150))?.tier, .constrained)
        XCTAssertNil(QualityAdvisor.recommend(ConnectionSpeedMeasurement(downloadMbps: .infinity)))
    }

    func testConstrainedRecommendationCanChangeOnlyOneRoute() throws {
        let other = Route(name: "other", host: "other.example", quality: RouteQualityOverrides(codec: .progressive))
        var route = Route(name: "selected", host: "chosen.example")
        route.quality.dynamicResolution = true
        var profile = ConnectionProfile(name: "test", host: "base.example", username: "test", routes: [route, other])
        profile.devices.camera = true
        profile.display.windowMode = .fullscreen
        let original = profile
        let recommendation = try XCTUnwrap(QualityAdvisor.recommend(ConnectionSpeedMeasurement(downloadMbps: 5)))
        XCTAssertTrue(recommendation.apply(to: &profile, routeID: route.id))
        XCTAssertEqual(profile.display, original.display)
        XCTAssertEqual(profile.devices, original.devices)
        XCTAssertEqual(profile.routes[1], other)
        let chosen = profile.routes[0].applying(to: profile)
        XCTAssertEqual(chosen.display.windowMode, .windowed)
        XCTAssertEqual(chosen.resolution, ResolutionOption(mode: .fixed, width: 1280, height: 800))
        XCTAssertEqual(chosen.experience.visualEffects.preset, .lowBandwidth)
        XCTAssertEqual(chosen.devices.sound, .remote)
        XCTAssertFalse(chosen.devices.camera)
        XCTAssertFalse(chosen.display.dynamicResolution)
    }

    func testLatencyQuantilesAndAutoDetectFallback() throws {
        let latency = LatencyMeasurement(samples: [5, 10, nil, 15, 20])
        XCTAssertEqual(latency.attempts, 5)
        XCTAssertEqual(latency.failures, 1)
        XCTAssertEqual(latency.medianMilliseconds, 12.5)
        XCTAssertEqual(try XCTUnwrap(latency.jitterMilliseconds), 12, accuracy: 0.01)
        let answer = ConnectionSpeedTest.result(latency: latency, download: nil, upload: nil, availability: .noSSH,
                                               autoDetect: EngineAutoDetect(bandwidthKbps: 100_000, rttMs: 1))
        XCTAssertEqual(answer.bandwidthAvailability, .serverAutoDetect)
        XCTAssertEqual(answer.measurement.rttMilliseconds, 12.5)
        XCTAssertEqual(answer.measurement.downloadMbps, 100)
        XCTAssertEqual(QualityAdvisor.recommend(answer.measurement)?.tier, .fast)
    }

    @MainActor
    func testLatencyUsesOnlyTheConfiguredRouteAndCountsTenAttempts() async {
        actor ProbeLog {
            var values: [(String, Int, Duration)] = []
            func call(_ host: String, _ port: Int, _ timeout: Duration) -> ProbeResult {
                values.append((host, port, timeout))
                return values.count % 2 == 0 ? .timedOut : .reachable(latencyMilliseconds: 3)
            }
        }
        let log = ProbeLog()
        var target = ConnectionProfile(host: "remote.example", tunnel: SSHTunnelOptions(enabled: true, host: "ssh.example", port: 2222))
        let result = await ConnectionSpeedTest.latency(profile: target, attempts: 10, timeout: .seconds(1), probe: {
            await log.call($0, $1, $2)
        })
        let calls = await log.values
        XCTAssertEqual(calls.count, 10)
        XCTAssertTrue(calls.allSatisfy { $0 == ("ssh.example", 2222, .seconds(1)) })
        XCTAssertEqual(result?.failures, 5)
        XCTAssertEqual(result?.medianMilliseconds, 3)
        target.tunnel.jumpHosts = "jump.example"
        let jump = await ConnectionSpeedTest.latency(profile: target, attempts: 10, timeout: .seconds(1), probe: {
            await log.call($0, $1, $2)
        })
        XCTAssertNil(jump)
        let after = await log.values
        XCTAssertEqual(after.count, 10)
    }

    func testSSHSpeedCommandsAreConstantAndSkipDifferentDirectNetworks() throws {
        var profile = ConnectionProfile(host: "rdp.example", tunnel: SSHTunnelOptions(host: "ssh.example"))
        XCTAssertEqual(ConnectionSpeedTest.bandwidthAvailability(profile: profile, controlPath: nil), .differentRoute)
        profile.tunnel.enabled = true
        profile.tunnel.authentication = .password
        XCTAssertEqual(ConnectionSpeedTest.bandwidthAvailability(profile: profile, controlPath: nil), .requiresSSHPassword)
        let download = try XCTUnwrap(SSHSpeedTest.arguments(profile: profile, controlPath: "/tmp/master", direction: .download))
        let upload = try XCTUnwrap(SSHSpeedTest.arguments(profile: profile, controlPath: "/tmp/master", direction: .upload))
        XCTAssertTrue(download.contains("Compression=no"))
        XCTAssertTrue(download.contains("StrictHostKeyChecking=yes"))
        XCTAssertTrue(download.contains("ProxyCommand=/usr/bin/false"))
        XCTAssertTrue(download.contains("PasswordAuthentication=no"))
        XCTAssertTrue(download.last?.contains("67108864 /dev/zero") == true)
        XCTAssertTrue(upload.last?.contains("/usr/bin/wc -c") == true)
        XCTAssertFalse(download.last?.contains("ssh.example") == true)
        XCTAssertFalse(upload.last?.contains("rdp.example") == true)
    }

    func testPasswordBindingSelectsExactSSHProfileUserHostAndPort() throws {
        var profile = ConnectionProfile(host: "remote.test", tunnel: SSHTunnelOptions(enabled: true, host: "ssh.test",
            port: 2222, username: "User", authentication: .password))
        let fake = "speed-test fixture"
        let credential = try XCTUnwrap(SpeedTestSSHCredential(password: fake, for: profile))
        let args = try XCTUnwrap(SSHSpeedTest.arguments(profile: profile, controlPath: nil, credential: credential,
                                                       direction: .download))
        XCTAssertTrue(args.contains("PasswordAuthentication=yes"))
        XCTAssertTrue(args.contains("NumberOfPasswordPrompts=1"))
        XCTAssertTrue(args.contains("StrictHostKeyChecking=yes"))
        XCTAssertFalse(args.contains(where: { $0.contains(fake) }))
        XCTAssertEqual(SpeedTestSSHCredential.loginTarget(for: profile), "User@ssh.test:2222")
        XCTAssertFalse(ConnectionSpeedTest.needsSSHPassword(profile: profile, controlPath: nil, credential: credential))

        let master = try XCTUnwrap(SSHSpeedTest.arguments(profile: profile, controlPath: "/tmp/master", credential: credential,
                                                         direction: .download))
        XCTAssertTrue(master.contains("PasswordAuthentication=no"))
        XCTAssertFalse(master.contains("PasswordAuthentication=yes"))
        let original = profile
        profile.tunnel.username = "user"
        XCTAssertFalse(credential.matches(profile))
        profile = original
        profile.tunnel.port = 22
        XCTAssertFalse(credential.matches(profile))
        profile = original
        profile.tunnel.host = "other.test"
        XCTAssertFalse(credential.matches(profile))
        XCTAssertFalse(credential.matches(original.duplicated()))
        profile = original
        profile.tunnel.jumpHosts = "jump.test"
        XCTAssertFalse(credential.matches(profile))
        XCTAssertNil(SSHSpeedTest.arguments(profile: profile, controlPath: nil, credential: credential, direction: .upload))
        XCTAssertEqual(ConnectionSpeedTest.bandwidthAvailability(profile: profile, controlPath: nil), .requiresSSHSession)
    }

    func testPasswordRouteRequiresAnExplicitOneTimeCredential() throws {
        var profile = ConnectionProfile(host: "remote.test", tunnel: SSHTunnelOptions(enabled: true, host: "ssh.test",
            username: "synthetic", authentication: .password))
        XCTAssertTrue(ConnectionSpeedTest.needsSSHPassword(profile: profile, controlPath: nil))
        XCTAssertNil(SSHSpeedTest.arguments(profile: profile, controlPath: nil, direction: .download))
        XCTAssertEqual(SpeedTestSSHCredential.loginTarget(for: profile), "synthetic@ssh.test:22")
        let credential = try XCTUnwrap(SpeedTestSSHCredential(password: "synthetic fixture", for: profile))
        XCTAssertTrue(credential.matches(profile))
        profile.tunnel.port = 22
        XCTAssertTrue(credential.matches(profile))
        profile.tunnel.port = 2244
        XCTAssertFalse(credential.matches(profile))
    }

    @MainActor
    func testPasswordTransferObtainsSyntheticSecretOnlyFromItsAskpassChild() async throws {
        let fake = "speed-fixture-only non-PW canary"
        let digest = SHA256.hash(data: Data((fake + "\n").utf8)).map { String(format: "%02x", $0) }.joined()
        let askpass = try AskpassResponder(secret: fake)
        defer { askpass.stop() }
        let fixture = #"""
        import hashlib, os, subprocess, sys
        env = os.environ
        assert env["SSH_ASKPASS_REQUIRE"] == "force"
        assert "SSH_AUTH_SOCK" not in env
        helper = [env["SSH_ASKPASS"]]
        value = subprocess.run(helper, capture_output=True, check=True).stdout
        assert hashlib.sha256(value).hexdigest() == sys.argv[1]
        needle = value.rstrip(b"\n").decode()
        assert all(needle not in text for text in sys.argv + list(env.values()))
        assert not subprocess.run(helper, capture_output=True, check=True).stdout
        sys.stdout.buffer.write(b"SOLEIL_SPEED_V1\n" + bytes(8192))
        """#
        let transferred = await SSHSpeedTest.transfer(executable: URL(fileURLWithPath: "/usr/bin/python3"),
            arguments: ["-c", fixture, digest], direction: .download, limit: 8192, askpass: askpass)
        XCTAssertGreaterThan(transferred ?? 0, 0)
        XCTAssertTrue(askpass.wasAsked)
        XCTAssertFalse(FileManager.default.fileExists(atPath: askpass.directory.path))
    }

    @MainActor
    func testLocalSyntheticChildTransfersBothDirectionsAndRejectsUnexpectedOutput() async {
        let shell = URL(fileURLWithPath: "/bin/sh")
        let bytes = 512 * 1024
        let down = await SSHSpeedTest.transfer(executable: shell,
            arguments: ["-c", "printf 'SOLEIL_SPEED_V1\\n'; exec /usr/bin/head -c 524288 /dev/zero"],
            direction: .download, limit: bytes)
        let up = await SSHSpeedTest.transfer(executable: shell,
            arguments: ["-c", "printf 'SOLEIL_SPEED_V1\\n'; exec /usr/bin/wc -c"], direction: .upload, limit: bytes)
        let invalid = await SSHSpeedTest.transfer(executable: shell,
            arguments: ["-c", "printf 'wrong output\\n'"], direction: .download, limit: bytes)
        XCTAssertGreaterThan(down ?? 0, 0)
        XCTAssertGreaterThan(up ?? 0, 0)
        XCTAssertNil(invalid)
    }

    @MainActor
    func testTransferDeadlineStopsAQuietChild() async {
        let started = ContinuousClock.now
        let result = await SSHSpeedTest.transfer(executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "printf 'SOLEIL_SPEED_V1\\n'; exec /bin/sleep 5"],
            direction: .download, limit: 1024, maximumTransferTime: .milliseconds(100))
        XCTAssertNil(result)
        XCTAssertLessThan(started.duration(to: .now), .seconds(2))
    }

    @MainActor
    func testCancellingTransferStopsAnOwnedChildThatIgnoresSIGTERM() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let record = directory.appendingPathComponent("pid")
        let task = Task {
            await SSHSpeedTest.transfer(executable: URL(fileURLWithPath: "/bin/sh"),
                arguments: ["-c", #"trap '' TERM; printf '%s\n' "$$" > "$1"; printf 'SOLEIL_SPEED_V1\n'; exec /bin/sleep 20"#,
                            "fixture", record.path], direction: .download, limit: 512)
        }
        defer { task.cancel() }
        let ready = ContinuousClock.now + .seconds(1)
        var loaded: String?
        while loaded == nil && ContinuousClock.now < ready {
            loaded = try? String(contentsOf: record, encoding: .utf8)
            if loaded == nil { try await Task.sleep(for: .milliseconds(20)) }
        }
        let pid = try XCTUnwrap(loaded.flatMap { Int32($0.trimmingCharacters(in: .whitespacesAndNewlines)) })
        task.cancel()
        let result = await task.value
        XCTAssertNil(result)
        let reaped = ContinuousClock.now + .seconds(1)
        while kill(pid, 0) == 0 && ContinuousClock.now < reaped {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(kill(pid, 0), -1)
    }

    @MainActor
    func testHistoryRetainsRouteIdentityAndExpiresOldMeasurements() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = MetricsStore(directory: directory)
        let profile = UUID(), route1 = UUID(), route2 = UUID()
        let now = Date()
        let reading = ConnectionSpeedMeasurement(serverRttMilliseconds: 10, downloadMbps: 50)
        let old = SpeedTestHistoryRecord(profileID: profile, routeID: route1,
            measuredAt: now.addingTimeInterval(-48 * 3600), measurement: reading)
        let current = SpeedTestHistoryRecord(profileID: profile, routeID: route2,
            measuredAt: now, kind: .quick, measurement: reading)
        try await store.recordSpeedTest(old)
        try await store.recordSpeedTest(current)
        let byRoute = await store.speedTests(for: profile, routeID: route1)
        XCTAssertEqual(byRoute, [old])
        await store.prune(now: now, maximumAge: 86400)
        let retained = await store.speedTests(for: profile)
        XCTAssertEqual(retained, [current])
    }

    func testVisualPresetsFollowNetworkAndExplicitFlagsAppearAfterNetwork() throws {
        let names = ["fonts", "window-drag", "menu-anims", "themes", "wallpaper", "aero"]
        let presets: [(VisualEffects, [Bool])] = [
            (VisualEffects(preset: .followNetwork), []),
            (VisualEffects(preset: .bestQuality), Array(repeating: true, count: 6)),
            (VisualEffects(preset: .balanced), [true, false, false, true, false, false]),
            (VisualEffects(preset: .lowBandwidth), Array(repeating: false, count: 6)),
            (VisualEffects(preset: .custom, fontSmoothing: false, windowDrag: true,
                           menuAnimations: true, themes: false, wallpaper: true, desktopComposition: false),
             [false, true, true, false, true, false]),
        ]
        var profile = ConnectionProfile(name: "test", host: "example.test", username: "test")
        profile.experience.network = .auto
        for (preset, flags) in presets {
            profile.experience.visualEffects = preset
            let arguments = try FreeRDPArgBuilder().previewArguments(for: profile)
            let expected = zip(names, flags).map { ($1 ? "+" : "-") + $0 }
            let actual = arguments.filter { names.contains(String($0.dropFirst())) }
            XCTAssertEqual(actual, expected)
            let network = try XCTUnwrap(arguments.firstIndex(of: "/network:auto"))
            XCTAssertTrue(actual.allSatisfy { (arguments.firstIndex(of: $0) ?? 0) > network })
        }
        let older = try JSONDecoder().decode(ExperienceOptions.self, from: Data("{}".utf8))
        XCTAssertEqual(older.visualEffects.preset, .followNetwork)
        XCTAssertFalse(older.quickLatencyTest)
    }
}
