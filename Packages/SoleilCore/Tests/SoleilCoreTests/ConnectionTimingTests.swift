import Network
import XCTest
@testable import SoleilCore

@MainActor
final class ConnectionTimingTests: XCTestCase {
    func testSegmentsAndMedianUseOnlyObservedResponses() async {
        var timing = ConnectionTiming()
        timing.preparation[.keychain] = 25
        timing.preparation[.ssh] = 70
        timing.recordEngine(.resolvingAddress, elapsedMs: 10, observedAtMs: 150)
        timing.recordEngine(.tcpConnected, elapsedMs: 30, observedAtMs: 170)
        timing.recordEngine(.capabilitiesCompleted, elapsedMs: 50, observedAtMs: 190)
        timing.recordEngine(.firstFrame, elapsedMs: 140, observedAtMs: 280)
        timing.recordEngine(.firstFrame, elapsedMs: 160, observedAtMs: 310)
        XCTAssertEqual(timing.firstFrameMilliseconds, 280)
        XCTAssertEqual(timing.segments.map(\.milliseconds), [25, 70, 45, 10, 20, 20, 90])
        var slow = ConnectionTiming()
        slow.recordEngine(.firstFrame, elapsedMs: 400, observedAtMs: 500)
        XCTAssertEqual(ConnectionTiming.medianFirstFrame(in: [timing, ConnectionTiming(), slow]), 390)
    }

    func testSummaryRetainsTimingAndDecodesLegacySummary() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = MetricsStore(directory: directory)
        let reference = MetricsSessionReference(profileID: UUID(), route: .direct)
        await store.start(reference, logFileURL: nil)
        var timing = ConnectionTiming()
        timing.recordEngine(.firstFrame, elapsedMs: 250, observedAtMs: 300)
        await store.updateConnectionTiming(timing, for: reference.id)
        let result = await store.finish(reference.id, reason: MetricsDisconnectReason(outcome: SessionOutcome(code: 0)))
        let summary = try XCTUnwrap(result)
        XCTAssertEqual(summary.connectionTiming?.firstFrameMilliseconds, 300)
        let oldEncoding = try JSONEncoder().encode(summary)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: oldEncoding) as? [String: Any])
        json.removeValue(forKey: "connectionTiming")
        let restored = try JSONDecoder().decode(MetricsSessionSummary.self,
                                               from: JSONSerialization.data(withJSONObject: json))
        XCTAssertNil(restored.connectionTiming)
    }

    func testPrewarmArgumentsRequireAConcreteNonInteractiveDestination() async throws {
        var profile = ConnectionProfile(host: "127.0.0.1", username: "rdpfixture",
            tunnel: SSHTunnelOptions(enabled: true, host: "192.0.2.8", port: 2222, username: "sshfixture"))
        let selection = SessionRouteSelection(original: profile)
        let args = try XCTUnwrap(SSHTunnelCommand.prewarmArguments(for: selection, localPort: 40_001, controlPath: "/test/c"))
        XCTAssertTrue(args.contains("StrictHostKeyChecking=yes"))
        XCTAssertTrue(args.contains("IdentityAgent=none"))
        XCTAssertTrue(args.contains("PasswordAuthentication=no"))
        XCTAssertTrue(args.contains("BatchMode=yes"))
        XCTAssertTrue(args.contains("127.0.0.1:40001:127.0.0.1:3389"))
        XCTAssertEqual(args.last, "192.0.2.8")
        profile.tunnel.host = "configured-alias"
        XCTAssertNil(SSHTunnelCommand.prewarmArguments(for: SessionRouteSelection(original: profile),
                                                       localPort: 40_001, controlPath: "/test/c"))
        profile.tunnel.authentication = .password
        XCTAssertNil(SSHTunnelReuseKey(SessionRouteSelection(original: profile)))
    }

    func testPrewarmedAndRetainedForwardBindsSSHNetworkTuning() async throws {
        var profile = ConnectionProfile(host: "127.0.0.1", username: "fixture",
            tunnel: SSHTunnelOptions(enabled: true, host: "192.0.2.8", port: 2222, username: "sshfixture"))
        let original = try XCTUnwrap(SSHTunnelReuseKey(SessionRouteSelection(original: profile)))
        profile.experience.networkTuning.sshDisableCompression = true
        profile.experience.networkTuning.sshInteractiveQoS = true
        let tuned = SessionRouteSelection(original: profile)
        XCTAssertNotEqual(SSHTunnelReuseKey(tuned), original)
        let arguments = try XCTUnwrap(SSHTunnelCommand.prewarmArguments(for: tuned, localPort: 40001, controlPath: "/test/c"))
        XCTAssertTrue(arguments.contains("Compression=no"))
        XCTAssertTrue(arguments.contains("IPQoS=af41"))
    }

    func testDirectAddressKeepsLogicalHostAndLeavesTunnelAndUserOverridesAlone() async throws {
        let profile = ConnectionProfile(name: "Fixture", host: "device.local", username: "fixture")
        let address = try XCTUnwrap(DirectAddressSelection(hostName: "device.local", numericAddress: "192.0.2.8", port: 3389))
        let builder = FreeRDPArgBuilder()
        let arguments = try builder.previewArguments(for: profile, directAddress: address)
        XCTAssertTrue(arguments.contains("/v:192.0.2.8:3389"))
        XCTAssertTrue(arguments.contains("/server-name:device.local"))
        var changed = profile
        changed.host = "other.local"
        XCTAssertFalse(try builder.previewArguments(for: changed, directAddress: address).contains("/server-name:device.local"))
        let tunnel = try builder.previewArguments(for: profile, tunnelPort: 40001, directAddress: address)
        XCTAssertTrue(tunnel.contains("/v:127.0.0.1:40001"))
        XCTAssertFalse(tunnel.contains("/server-name:device.local"))
        changed = profile
        changed.extraArguments = "/server-name:override.local"
        let overrides = try builder.previewArguments(for: changed, directAddress: address)
        XCTAssertTrue(overrides.contains("/v:device.local:3389"))
        XCTAssertTrue(overrides.contains("/server-name:override.local"))
    }

    func testNetworkFrameworkSelectsAResolvedLoopbackEndpoint() async throws {
        let server = NWParameters.tcp
        server.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: server)
        let queue = DispatchQueue(label: "io.github.leoing7.soleil.test-direct-address")
        let (states, continuation) = AsyncStream<UInt16>.makeStream()
        listener.stateUpdateHandler = { [weak listener] state in
            if case .ready = state, let port = listener?.port {
                continuation.yield(port.rawValue)
                continuation.finish()
            } else if case .failed = state {
                continuation.finish()
            }
        }
        listener.newConnectionHandler = { connection in
            connection.start(queue: queue)
        }
        listener.start(queue: queue)
        defer { listener.cancel() }
        var iterator = states.makeAsyncIterator()
        let readyPort = await iterator.next()
        let port = try XCTUnwrap(readyPort)
        let resolved = await ConnectionDiagnostics.addresses("localhost")
        if resolved.count < 2 { throw XCTSkip("loopback resolves to a single address") }
        let profile = ConnectionProfile(host: "localhost", port: Int(port))
        let selected = await DirectAddressSelection.select(for: profile)
        XCTAssertEqual(selected?.hostName, "localhost")
        XCTAssertTrue(selected.map { resolved.contains($0.numericAddress) } == true)
    }

    func testTunnelRevisionNoticesFileReplacementUsingMetadataOnly() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("synthetic")
        let missing = try XCTUnwrap(SSHTunnelReuseRevision.Revision.capture(path.path))
        try Data("first".utf8).write(to: path)
        let first = try XCTUnwrap(SSHTunnelReuseRevision.Revision.capture(path.path))
        XCTAssertNotEqual(first, missing)
        XCTAssertEqual(first, SSHTunnelReuseRevision.Revision.capture(path.path))
        try Data("later".utf8).write(to: path, options: .atomic)
        XCTAssertNotEqual(first, SSHTunnelReuseRevision.Revision.capture(path.path))
    }

    func testReuseIdentityChangesWithForwardDestinationSSHIdentityAndRouteID() async throws {
        var profile = ConnectionProfile(host: "127.0.0.1", username: "fixture",
            tunnel: SSHTunnelOptions(enabled: true, host: "192.0.2.8", port: 2222, username: "sshfixture"))
        let original = SessionRouteSelection(original: profile)
        let key = try XCTUnwrap(SSHTunnelReuseKey(original))
        profile.port = 3390
        XCTAssertNotEqual(SSHTunnelReuseKey(SessionRouteSelection(original: profile)), key)
        profile = original.original
        profile.tunnel.username = "other"
        XCTAssertNotEqual(SSHTunnelReuseKey(SessionRouteSelection(original: profile)), key)
        let route = Route(name: "SSH", mode: .sshTunnel, host: "127.0.0.1")
        XCTAssertNotEqual(SSHTunnelReuseKey(SessionRouteSelection(original: original.original, route: route)), key)
    }
}
