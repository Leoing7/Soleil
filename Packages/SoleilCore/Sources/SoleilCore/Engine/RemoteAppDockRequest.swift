import Foundation

public enum RemoteAppDockRequest {
    public static let lifespan: UInt64 = 1_000_000_000

    public static func activationDeadline(sent: UInt64, now: UInt64, after previous: UInt64,
                                          requestingPID: Int32, activePID: Int32?) -> UInt64? {
        guard sent > previous, sent <= now, now - sent < lifespan,
              requestingPID > 0, requestingPID == activePID, sent <= UInt64.max - lifespan else { return nil }
        return sent + lifespan
    }

    public struct Launch: Equatable, Sendable {
        public let profileID: UUID
        public let programID: UUID

        public init?(url: URL) {
            guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
                  components.scheme?.lowercased() == "soleil", components.host?.lowercased() == "remoteapp",
                  components.query == nil, components.fragment == nil,
                  components.user == nil, components.password == nil, components.port == nil else { return nil }
            let parts = components.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: false)
            guard parts.count == 3, parts[0].isEmpty,
                  let profile = UUID(uuidString: String(parts[1])), let program = UUID(uuidString: String(parts[2]))
            else { return nil }
            profileID = profile
            programID = program
        }
    }
}
