import XCTest
@testable import SoleilCore

@MainActor
final class RouteSelectionTests: XCTestCase {
    func testAutomaticPrefersPriorityOverProbeCompletionOrder() async {
        let profile = fixture()
        let result = await RouteResolver.resolve(profile) { host, _, timeout in
            if timeout != .seconds(1) { return .otherError }
            if host == "lan.test" { try? await Task.sleep(for: .milliseconds(30)) }
            return .reachable(latencyMilliseconds: 1)
        }
        XCTAssertEqual(result, .selected(SessionRouteSelection(original: profile, route: profile.routes[0])))
    }

    func testSSHRouteUsesConfiguredSSHProbeAndAppliesActualRDPAddressAndQuality() async throws {
        var profile = fixture()
        profile.routes[1].mode = .sshTunnel
        profile.routes[1].port = 3391
        profile.routes[1].quality = RouteQualityOverrides(codec: .avc420, network: .lan)
        let result = await RouteResolver.resolve(profile) { host, port, _ in
            host == "gateway.test" && port == 2222 ? .reachable(latencyMilliseconds: 1) : .refused
        }
        guard case let .selected(chosen) = result else { return XCTFail("No route selected") }
        XCTAssertEqual(chosen.actual.host, "overlay.test")
        XCTAssertEqual(chosen.actual.port, 3391)
        XCTAssertTrue(chosen.actual.tunnel.enabled)
        XCTAssertEqual(chosen.actual.display.codec, .avc420)
        XCTAssertEqual(chosen.actual.experience.network, .lan)
        XCTAssertEqual(chosen.original, profile)
    }

    func testLegacyAndFixedInitialKeepLaunchBehaviorWithoutPreflight() async {
        var profile = fixture()
        profile.routes = []
        let legacy = await RouteResolver.resolve(profile) { _, _, _ in
            XCTFail("Legacy launch must preserve normal connection behavior")
            return .refused
        }
        XCTAssertEqual(legacy, .selected(SessionRouteSelection(original: profile)))

        profile = fixture()
        profile.preferredRouteID = profile.routes[1].id
        let fixed = await RouteResolver.resolve(profile) { _, _, _ in
            XCTFail("Fixed route is the explicitly selected connection")
            return .refused
        }
        XCTAssertEqual(fixed, .selected(SessionRouteSelection(original: profile, route: profile.routes[1])))
    }

    func testRecoveryKeepsOriginalWhenAvailableAndFindsAlternateWhenItFails() async {
        let profile = fixture()
        let previous = SessionRouteSelection(original: profile, route: profile.routes[1])
        let reachable = await RouteResolver.resolve(profile, recovering: previous) { _, _, _ in
            .reachable(latencyMilliseconds: 1)
        }
        XCTAssertEqual(reachable, .selected(previous))
        let alternate = await RouteResolver.resolve(profile, recovering: previous) { host, _, _ in
            host == "lan.test" ? .reachable(latencyMilliseconds: 1) : .timedOut
        }
        XCTAssertEqual(alternate, .selected(SessionRouteSelection(original: profile, route: profile.routes[0])))
    }

    func testJumpHostFallbackIsNeverProbedOrAutomaticallyRecovered() async {
        var profile = fixture()
        profile.routes[1].mode = .sshTunnel
        profile.tunnel.jumpHosts = "bastion.test"
        let jump = SessionRouteSelection(original: profile, route: profile.routes[1])
        let launched = await RouteResolver.resolve(profile) { host, _, _ in
            host == "lan.test" ? .refused : .reachable(latencyMilliseconds: 1)
        }
        XCTAssertEqual(launched, .selected(jump))
        let recovery = await RouteResolver.resolve(profile, recovering: jump) { _, _, _ in .refused }
        XCTAssertEqual(recovery, .noReachableRoute)
    }

    func testSelectionIdentityRejectsEndpointTunnelAndCertificateChanges() async {
        let profile = fixture()
        let selected = SessionRouteSelection(original: profile, route: profile.routes[0])
        var edited = profile
        edited.routes[0].name = "Renamed"
        edited.routes[0].quality.codec = .avc420
        XCTAssertNotNil(selected.refreshed(in: edited))
        edited.routes[0].mode = .sshTunnel
        XCTAssertNil(selected.refreshed(in: edited))
        edited = profile
        edited.routes[0].host = "other.test"
        XCTAssertNil(selected.refreshed(in: edited))
        edited = profile
        edited.security.certificatePolicy = .prompt
        XCTAssertNil(selected.refreshed(in: edited))
        edited = profile
        edited.routes[0].enabled = false
        XCTAssertNil(selected.refreshed(in: edited))
    }

    func testSavedGroupDoesNotAuthorizeAddedRoutesBeforeSuccessfulLogin() async throws {
        var profile = fixture()
        let passwords = SavedPasswords(store: InMemorySecretStore())
        let initial = SessionRouteSelection(original: profile, route: profile.routes[0])
        try passwords.save("fixture-password", for: initial)
        XCTAssertEqual(passwords.password(for: initial), "fixture-password")
        XCTAssertTrue(passwords.hasPassword(for: SessionRouteSelection(original: profile, route: profile.routes[1])))

        let extra = Route(name: "New", host: "new.test")
        let previous = profile
        profile.routes.append(extra)
        passwords.reconcileRDPBinding(from: previous, to: profile)
        let new = SessionRouteSelection(original: profile, route: extra)
        XCTAssertNil(passwords.password(for: new))
        try passwords.save("fixture-password", for: new)
        XCTAssertTrue(passwords.hasPassword(for: new))
        XCTAssertTrue(passwords.hasPassword(for: SessionRouteSelection(original: profile, route: profile.routes[0])))

        try passwords.save("different-fixture-password", for: new)
        XCTAssertFalse(passwords.hasPassword(for: SessionRouteSelection(original: profile, route: profile.routes[0])))
        XCTAssertTrue(passwords.hasPassword(for: new))
    }

    func testRemovedRouteDoesNotRegainAuthorityWhenReaddedAndUserChangeRevokesGroup() async throws {
        let profile = fixture()
        let passwords = SavedPasswords(store: InMemorySecretStore())
        try passwords.save("fixture", for: SessionRouteSelection(original: profile, route: profile.routes[0]))
        var deleted = profile
        deleted.routes.removeLast()
        passwords.reconcileRDPBinding(from: profile, to: deleted)
        passwords.reconcileRDPBinding(from: deleted, to: profile)
        XCTAssertFalse(passwords.hasPassword(for: SessionRouteSelection(original: profile, route: profile.routes[1])))
        XCTAssertTrue(passwords.hasPassword(for: SessionRouteSelection(original: profile, route: profile.routes[0])))
        var userChanged = profile
        userChanged.username = "different"
        passwords.reconcileRDPBinding(from: profile, to: userChanged)
        XCTAssertFalse(passwords.hasPassword(for: SessionRouteSelection(original: profile, route: profile.routes[0])))
    }

    func testLegacyBindingIsMigratedOnlyForItsOriginalAddress() async throws {
        var previous = fixture()
        previous.routes = []
        let passwords = SavedPasswords(store: InMemorySecretStore())
        try passwords.save("fixture", for: previous)
        let group = fixture(id: previous.id)
        passwords.reconcileRDPBinding(from: previous, to: group)
        XCTAssertTrue(passwords.hasPassword(for: SessionRouteSelection(original: group, route: group.routes[0])))
        XCTAssertFalse(passwords.hasPassword(for: SessionRouteSelection(original: group, route: group.routes[1])))
    }

    func testRouteAddedAfterPromptIsNotAuthorizedByInitialSave() async throws {
        let original = fixture()
        let previousSelection = SessionRouteSelection(original: original, route: original.routes[0])
        var edited = original
        let added = Route(name: "Later", host: "added.test")
        edited.routes.append(added)
        let passwords = SavedPasswords(store: InMemorySecretStore())
        try passwords.save("fixture", for: previousSelection, current: edited)
        XCTAssertFalse(passwords.hasPassword(for: SessionRouteSelection(original: edited, route: added)))
    }

    func testRouteBindingDistinguishesTunnelFromDirectForIdenticalRDPHost() async throws {
        var profile = fixture()
        profile.routes[1].host = profile.routes[0].host
        let direct = SessionRouteSelection(original: profile, route: profile.routes[0])
        profile.routes[1].mode = .sshTunnel
        let tunnel = SessionRouteSelection(original: profile, route: profile.routes[1])
        XCTAssertFalse(direct.sameEndpoint(as: tunnel))
        let passwords = SavedPasswords(store: InMemorySecretStore())
        try passwords.save("fixture", for: direct, current: profile)
        XCTAssertFalse(passwords.hasPassword(for: tunnel))
    }

    private func fixture(id: UUID = UUID()) -> ConnectionProfile {
        var profile = ConnectionProfile(id: id, name: "Device", host: "lan.test", username: "test-user")
        profile.tunnel.host = "gateway.test"
        profile.tunnel.port = 2222
        profile.routes = [
            Route(name: "LAN", host: "lan.test"),
            Route(name: "Overlay", host: "overlay.test"),
        ]
        return profile
    }
}
