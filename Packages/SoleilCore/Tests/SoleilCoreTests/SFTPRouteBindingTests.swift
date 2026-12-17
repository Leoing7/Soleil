import XCTest
@testable import SoleilCore

final class SFTPRouteBindingTests: XCTestCase {
    func testOldReadyConnectionCannotServeNewRoute() throws {
        let old = profile(host: "old.example")
        var updated = old
        updated.tunnel.host = "new.example"
        let cachedConnection = try XCTUnwrap(SFTPRouteBinding(old))
        let newlyQueuedUpload = try XCTUnwrap(SFTPRouteBinding(updated))

        XCTAssertFalse(cachedConnection.allows(newlyQueuedUpload, current: updated))
        XCTAssertFalse(cachedConnection.allows(cachedConnection, current: updated))
        XCTAssertTrue(newlyQueuedUpload.allows(newlyQueuedUpload, current: updated))
    }

    func testPendingTransferCannotResumeAgainstChangedRoute() throws {
        let old = profile(host: "files.example")
        var changed = old
        changed.tunnel.port = 2222
        let pendingTransfer = try XCTUnwrap(SFTPRouteBinding(old))
        let fallbackConnection = try XCTUnwrap(SFTPRouteBinding(changed))

        XCTAssertFalse(pendingTransfer.matches(changed))
        XCTAssertFalse(fallbackConnection.allows(pendingTransfer, current: changed))
        XCTAssertFalse(pendingTransfer.matches(nil))
        XCTAssertTrue(pendingTransfer.allows(pendingTransfer, current: old))
    }

    func testIdentityIncludesUserJumpHostAndAuthenticationOptions() throws {
        let original = profile(host: "files.example")
        let expected = try XCTUnwrap(SFTPRouteBinding(original))
        var changed = original
        changed.tunnel.username = "other-user"
        XCTAssertFalse(expected.matches(changed))
        changed = original
        changed.tunnel.jumpHosts = "new-gateway.example"
        XCTAssertFalse(expected.matches(changed))
        changed = original
        changed.tunnel.authentication = .key
        changed.tunnel.identityFile = "/test/key"
        XCTAssertFalse(expected.matches(changed))
        changed = original
        changed.tunnel.enabled = false
        XCTAssertFalse(expected.matches(changed))
        changed = original
        changed.name = "Renamed"
        changed.host = "new-rdp-only.example"
        XCTAssertTrue(expected.matches(changed))
    }

    private func profile(host: String) -> ConnectionProfile {
        var profile = ConnectionProfile()
        profile.tunnel = SSHTunnelOptions(enabled: true, host: host, username: "test-user")
        return profile
    }
}
