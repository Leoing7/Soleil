import Foundation

/// A single connection requested by an opened document. Explicit library imports have their own policy.
public struct RDPFileConnection: Sendable {
    public private(set) var profile: ConnectionProfile
    public let app: RemoteApp?
    public let ignoredFieldCount: Int
    private let hasFileUsername: Bool

    public init(file: RDPFile) throws {
        guard let endpoint = file.endpoint() else { throw PublishedAppImport.Failure.addressMissing }
        let allowed = ["username": "s", "domain": "s", "screen mode id": "i", "desktopwidth": "i",
                       "desktopheight": "i", "audiomode": "i"]
        var fields = [RDPFile.Entry(key: "full address", type: "s", value: endpoint.host)]
        for (key, type) in allowed {
            if let value = file.value(key, type) { fields.append(.init(key: key, type: type, value: value)) }
        }
        var profile = try RDPFile(entries: fields).importProfile(name: endpoint.host).profile
        profile.port = endpoint.port
        // A file may only narrow the clipboard: 0 turns it off, 1 keeps this Mac's default.
        if file.value("redirectclipboard", "i") == "0" { profile.devices.clipboard = .off }
        guard Self.isValidUsername(profile.username) else {
            throw OpenError.invalidUser
        }

        if file.entries.contains(where: { $0.key == "remoteapplicationmode" }) {
            guard let mode = file.value("remoteapplicationmode", "i").flatMap(Int.init), (0...1).contains(mode)
            else { throw PublishedAppImport.Failure.invalidApp }
            if mode == 1 {
                guard let program = file.value("remoteapplicationprogram", "s"), !program.isEmpty
                else { throw PublishedAppImport.Failure.invalidApp }
                var requested: RemoteApp
                if program.hasPrefix("||") {
                    requested = try PublishedAppImport.app(from: file, for: profile)
                } else {
                    requested = RemoteApp(name: file.value("remoteapplicationname", "s") ?? "", program: program)
                }
                try requested.validate()
                let arguments = file.value("remoteapplicationcmdline", "s") ?? ""
                guard arguments.utf16.count <= RemoteAppField.arguments.maxLength,
                      !arguments.unicodeScalars.contains(where: CharacterSet.controlCharacters.union(.newlines).contains)
                else { throw PublishedAppImport.Failure.invalidApp }
                requested.arguments = arguments
                app = requested
                profile.remoteApps = [requested]
            } else {
                app = nil
            }
        } else {
            app = nil
        }
        self.profile = profile
        hasFileUsername = !profile.username.isEmpty
        let recognized = Set(allowed.keys).union(["full address", "alternate full address", "server port",
            "redirectclipboard",
            "remoteapplicationmode", "remoteapplicationprogram", "remoteapplicationcmdline", "remoteapplicationname"])
        ignoredFieldCount = Set(file.entries.map(\.key)).subtracting(recognized).count
    }

    public static func isValidUsername(_ username: String) -> Bool {
        username.utf16.count <= 256 &&
            !username.unicodeScalars.contains(where: CharacterSet.controlCharacters.union(.newlines).contains)
    }

    public mutating func setUsernameIfMissing(_ username: String) {
        guard profile.username.isEmpty, Self.isValidUsername(username) else { return }
        profile.username = username
    }

    /// A missing account must never select somebody else's saved credential or running RAIL session.
    public func matches(_ candidate: ConnectionProfile) -> Bool {
        !profile.username.isEmpty && profile.port == candidate.port
            && profile.username.caseInsensitiveCompare(candidate.username) == .orderedSame
            && DiagnosticEndpoint.normalizedHost(candidate.host)?.lowercased() == profile.host.lowercased()
    }

    public func savedDevice(in devices: [ConnectionProfile]) -> ConnectionProfile? {
        guard hasFileUsername else { return nil }
        let candidates = devices.filter { !matchingDirectRoutes(in: $0).isEmpty }
        return candidates.count == 1 ? candidates.first : nil
    }

    /// Only a direct, enabled route for the exact confirmed endpoint may lend its credential.
    public func credentialRoute(in devices: [ConnectionProfile]) -> SessionRouteSelection? {
        guard let device = savedDevice(in: devices) else { return nil }
        let routes = matchingDirectRoutes(in: device)
        return routes.count == 1 ? routes.first : nil
    }

    private func matchingDirectRoutes(in profile: ConnectionProfile) -> [SessionRouteSelection] {
        SessionRouteSelection.choices(for: profile).filter {
            isMatchingDirectEndpoint($0.actual) &&
                (profile.preferredRouteID == nil || profile.preferredRouteID == $0.route?.id)
        }
    }

    private func isMatchingDirectEndpoint(_ candidate: ConnectionProfile) -> Bool {
        // Extra arguments can change the address or add a gateway outside the route binding.
        !candidate.tunnel.enabled && candidate.extraArguments.isEmpty && matches(candidate)
    }

    /// A running RemoteApp session that may take this document's program: same direct endpoint and
    /// account, and a clipboard no more open than the document allows.
    public func runningSession(in remoteAppSessions: [ConnectionProfile]) -> UUID? {
        guard app != nil else { return nil }
        return remoteAppSessions.first {
            isMatchingDirectEndpoint($0) && $0.devices.clipboardWithin(profile.devices)
        }?.id
    }

    /// The bundled FreeRDP client accepts /app-cmd separately, preserving quotes and commas.
    /// /app's comma-delimited fields are still validated by RemoteAppLaunch.
    public static func engineArguments(_ desktop: [String], app: RemoteApp) throws(RemoteAppError) -> [String] {
        if (try? app.validate()) != nil { return try RemoteAppLaunch.arguments(desktop, app: app) }
        guard app.arguments.utf16.count <= RemoteAppField.arguments.maxLength else { throw .tooLong(field: .arguments) }
        guard !app.arguments.unicodeScalars.contains(where: CharacterSet.controlCharacters.union(.newlines).contains) else {
            throw .unsafeCharacter(field: .arguments)
        }
        var withoutArguments = app
        withoutArguments.arguments = ""
        return try RemoteAppLaunch.arguments(desktop, app: withoutArguments) + ["/app-cmd:\(app.arguments)"]
    }

    public static func executeCommand(for app: RemoteApp) throws(RemoteAppError) -> EngineControlCommand {
        var withoutArguments = app
        withoutArguments.arguments = ""
        try withoutArguments.validate()
        guard app.arguments.utf16.count <= RemoteAppField.arguments.maxLength else { throw .tooLong(field: .arguments) }
        guard !app.arguments.unicodeScalars.contains(where: CharacterSet.controlCharacters.union(.newlines).contains) else {
            throw .unsafeCharacter(field: .arguments)
        }
        return .railExec(program: app.trimmed.program, arguments: app.arguments, workingDirectory: "")
    }

    public enum OpenError: LocalizedError {
        case invalidUser
        public var errorDescription: String? { "文件中的用户名无效。" }
    }
}

/// Ordered RAIL requests owned by a single session. Ending the session drops its unsent work.
public struct RDPFileProgramQueue: Sendable {
    private var programs: [UUID: [RemoteApp]] = [:]

    public init() {}

    public mutating func append(_ app: RemoteApp, for session: UUID) {
        programs[session, default: []].append(app)
    }

    public func isEmpty(for session: UUID) -> Bool { first(for: session) == nil }

    public func first(for session: UUID) -> RemoteApp? { programs[session]?.first }

    public mutating func removeFirst(for session: UUID) -> RemoteApp? {
        guard programs[session]?.isEmpty == false else { return nil }
        let first = programs[session]?.removeFirst()
        if programs[session]?.isEmpty == true { programs[session] = nil }
        return first
    }

    public mutating func clear(for session: UUID) { programs[session] = nil }
}
