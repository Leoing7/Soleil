import Foundation
import Security

public struct SecretMetadata: Equatable, Sendable {
    public let binding: String
    public let modifiedAt: Date?
    public let revision: UUID?

    public init(binding: String, modifiedAt: Date? = nil, revision: UUID? = nil) {
        self.binding = binding
        self.modifiedAt = modifiedAt
        self.revision = revision
    }
}

public struct SecretEntry: Sendable {
    public let password: String
    public let metadata: SecretMetadata

    public init(password: String, metadata: SecretMetadata) {
        self.password = password
        self.metadata = metadata
    }
}

public enum SecretReadIntent: Equatable, Sendable {
    case unattended
    case userInitiated
}

/// Raw secret storage: one password per account, plus a non-secret binding
/// string that can be read without touching the secret.
public protocol SecretStore: Sendable {
    /// The password and its binding, or nil if there is none.
    func read(account: String) throws -> (password: String, binding: String)?
    func read(account: String, intent: SecretReadIntent) throws -> (password: String, binding: String)?
    func readEntry(account: String) throws -> SecretEntry?
    func metadata(account: String) throws -> SecretMetadata?
    /// The binding of a stored password without reading the secret (no Keychain prompt).
    func binding(account: String) throws -> String?
    func write(account: String, password: String, binding: String, label: String) throws
    func delete(account: String) throws
    func updateBinding(account: String, binding: String) throws
}

public extension SecretStore {
    func read(account: String, intent: SecretReadIntent) throws -> (password: String, binding: String)? {
        try read(account: account)
    }

    func readEntry(account: String) throws -> SecretEntry? {
        guard let saved = try read(account: account), let metadata = try metadata(account: account),
              metadata.binding == saved.binding else { return nil }
        return SecretEntry(password: saved.password, metadata: metadata)
    }

    func metadata(account: String) throws -> SecretMetadata? {
        try binding(account: account).map { SecretMetadata(binding: $0) }
    }

    func updateBinding(account: String, binding: String) throws {
        try delete(account: account)
    }
}

public struct SecretStoreError: Error, Equatable, LocalizedError {
    public let status: OSStatus

    public init(status: OSStatus) {
        self.status = status
    }

    public var errorDescription: String? {
        let text = SecCopyErrorMessageString(status, nil) as String? ?? "OSStatus \(status)"
        return "钥匙串操作失败：\(text)"
    }
}

/// Which login of a connection a secret belongs to.
public enum SecretKind: Sendable, CaseIterable {
    /// The remote desktop's password.
    case rdp
    /// The SSH server's password, for connections through an SSH tunnel.
    case ssh
}

/// Passwords the user chose to remember: per connection, one for the remote
/// desktop and one for its SSH tunnel.
///
/// A password is bound to the user and endpoint it was saved for: after either
/// changes, the stored one is no longer used and is removed.
public struct SavedPasswords: Sendable {
    public let store: any SecretStore

    public init(store: any SecretStore = KeychainSecretStore()) {
        self.store = store
    }

    /// What a stored password is valid for, e.g. `leo@192.168.50.50:3389`
    /// or, for the tunnel, `ssh:maple@192.168.50.198`.
    public static func binding(for profile: ConnectionProfile, kind: SecretKind = .rdp) -> String {
        switch kind {
        case .rdp:
            let user = profile.username.trimmingCharacters(in: .whitespaces)
            return "\(user)@\(profile.endpoint.lowercased())"
        case .ssh:
            return "ssh:\(profile.tunnel.summary.lowercased())"
        }
    }

    static func account(for profileID: UUID, kind: SecretKind = .rdp) -> String {
        switch kind {
        case .rdp: return profileID.uuidString
        case .ssh: return profileID.uuidString + ".ssh"
        }
    }

    /// The remembered password, or nil if none matches this connection.
    /// Reading may show the system's Keychain access prompt; a denied or failed
    /// read counts as "no password".
    public func password(for profile: ConnectionProfile, kind: SecretKind = .rdp,
                         intent: SecretReadIntent = .userInitiated) -> String? {
        let account = Self.account(for: profile.id, kind: kind)
        guard let binding = try? store.binding(account: account) else { return nil }
        let expected = Self.binding(for: profile, kind: kind)
        guard binding == expected else {
            if intent == .userInitiated { try? store.delete(account: account) }
            return nil
        }
        guard let saved = try? store.read(account: account, intent: intent) else { return nil }
        guard saved.binding == expected, !saved.password.isEmpty else {
            if intent == .userInitiated { try? store.delete(account: account) }
            return nil
        }
        return saved.password
    }

    /// Whether a password matching this connection is stored. Does not read the secret.
    public func hasPassword(for profile: ConnectionProfile, kind: SecretKind = .rdp) -> Bool {
        guard let binding = try? store.binding(account: Self.account(for: profile.id, kind: kind)) else {
            return false
        }
        return binding == Self.binding(for: profile, kind: kind)
    }

    public func save(_ password: String, for profile: ConnectionProfile, kind: SecretKind = .rdp) throws {
        guard !password.isEmpty else { return }
        let name = profile.name.trimmingCharacters(in: .whitespaces)
        let title = name.isEmpty ? profile.endpoint : name
        try store.write(account: Self.account(for: profile.id, kind: kind), password: password,
                        binding: Self.binding(for: profile, kind: kind),
                        label: kind == .rdp ? "Soleil：\(title)" : "Soleil SSH：\(title)")
    }

    private struct RouteBinding: Codable {
        let username: String
        let targets: [String]

        private static let prefix = "routes-v1:"

        init(username: String, targets: Set<String>) {
            self.username = username
            self.targets = targets.sorted()
        }

        static func parse(_ text: String) -> RouteBinding? {
            guard text.hasPrefix(prefix), let data = Data(base64Encoded: String(text.dropFirst(prefix.count)))
            else { return nil }
            return try? JSONDecoder().decode(Self.self, from: data)
        }

        func encoded() throws -> String {
            Self.prefix + (try JSONEncoder().encode(self)).base64EncodedString()
        }
    }

    private struct RouteTarget: Encodable {
        let endpoint: String
        let tunnel: SSHTunnelOptions?
    }

    private static func routeTarget(_ selection: SessionRouteSelection) -> String {
        let profile = selection.actual
        let target = RouteTarget(endpoint: profile.endpoint.lowercased(), tunnel: profile.tunnel.enabled ? profile.tunnel : nil)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return (try? encoder.encode(target).base64EncodedString()) ?? ""
    }

    private static func username(_ profile: ConnectionProfile) -> String {
        profile.username.trimmingCharacters(in: .whitespaces)
    }

    private static func permittedTargets(_ profile: ConnectionProfile) -> Set<String> {
        // Disabled routes are still configured; disabling a route pauses its use without changing its identity.
        let selections = profile.routes.isEmpty
            ? [SessionRouteSelection(original: profile)]
            : profile.routes.map { SessionRouteSelection(original: profile, route: $0) }
        return Set(selections.map(routeTarget).filter { !$0.isEmpty })
    }

    /// Checks a chosen route's binding before requesting any secret data from Keychain.
    public func password(for selection: SessionRouteSelection, kind: SecretKind = .rdp,
                         intent: SecretReadIntent = .unattended) -> String? {
        let account = Self.account(for: selection.original.id, kind: kind)
        guard let binding = try? store.binding(account: account),
              Self.bindingMatches(binding, selection: selection, kind: kind),
              let saved = try? store.read(account: account, intent: intent),
              Self.bindingMatches(saved.binding, selection: selection, kind: kind), !saved.password.isEmpty
        else { return nil }
        return saved.password
    }

    public func hasPassword(for selection: SessionRouteSelection, kind: SecretKind = .rdp) -> Bool {
        guard let binding = try? store.binding(account: Self.account(for: selection.original.id, kind: kind))
        else { return false }
        return Self.bindingMatches(binding, selection: selection, kind: kind)
    }

    public func storedRDPBinding(for profile: ConnectionProfile) -> String? {
        guard let binding = try? store.binding(account: Self.account(for: profile.id)),
              !Self.authorizedTargets(binding, in: profile).isEmpty else { return nil }
        return binding
    }

    public static func hasRDPBinding(_ binding: String, for profile: ConnectionProfile) -> Bool {
        !authorizedTargets(binding, in: profile).isEmpty
    }

    /// Selects metadata for saved accounts the current device library is allowed to read.
    /// An orphan or a password whose endpoint changed never requests startup authorization.
    func startupBindings(for profiles: [ConnectionProfile]) -> [(account: String, binding: String)] {
        profiles.flatMap { profile in
            var bindings: [(String, String)] = []
            if let rdp = storedRDPBinding(for: profile) {
                bindings.append((Self.account(for: profile.id), rdp))
            }
            let account = Self.account(for: profile.id, kind: .ssh)
            if let ssh = try? store.binding(account: account) {
                let targets = [profile] + SessionRouteSelection.choices(for: profile).map(\.actual)
                if targets.contains(where: { $0.tunnel.isConfigured && Self.binding(for: $0, kind: .ssh) == ssh }) {
                    bindings.append((account, ssh))
                }
            }
            return bindings
        }
    }

    /// Saves only after authentication. Adding an endpoint does not change the existing password's authority.
    public func save(_ password: String, for selection: SessionRouteSelection, kind: SecretKind = .rdp,
                     current: ConnectionProfile? = nil) throws {
        guard !password.isEmpty else { return }
        let profile = selection.original
        guard kind == .rdp, !profile.routes.isEmpty else {
            try save(password, for: selection.actual, kind: kind)
            return
        }
        let account = Self.account(for: profile.id)
        let newTarget = Self.routeTarget(selection)
        guard !newTarget.isEmpty, Self.permittedTargets(profile).contains(newTarget) else { return }
        let current = current ?? profile
        let currentTargets = Self.permittedTargets(current)
        guard current.id == profile.id, Self.username(current) == Self.username(profile),
              currentTargets.contains(newTarget) else { return }
        let existing = try store.binding(account: account)
        var targets = Self.permittedTargets(profile).intersection(currentTargets)
        if let existing {
            let formerTargets = Self.authorizedTargets(existing, in: current)
            // A changed password cannot be silently substituted for the password approved on older routes.
            targets = [newTarget]
            if !formerTargets.isEmpty, let former = try? store.read(account: account), former.password == password {
                targets.formUnion(formerTargets)
            }
        }
        let binding = try RouteBinding(username: Self.username(profile), targets: targets).encoded()
        let label = profile.name.trimmingCharacters(in: .whitespaces)
        try store.write(account: account, password: password, binding: binding,
                        label: "Soleil：\(label.isEmpty ? selection.actual.endpoint : label)")
    }

    /// Revokes removed or edited routes so re-adding them requires authorization again.
    public func reconcileRDPBinding(from previous: ConnectionProfile, to current: ConnectionProfile) {
        guard previous.id == current.id else { return }
        let account = Self.account(for: current.id)
        guard let binding = try? store.binding(account: account) else { return }
        let permitted = Self.authorizedTargets(binding, in: previous).intersection(Self.permittedTargets(current))
        guard Self.username(previous) == Self.username(current), !permitted.isEmpty else {
            try? store.delete(account: account)
            return
        }
        guard !current.routes.isEmpty || RouteBinding.parse(binding) != nil else { return }
        if let parsed = RouteBinding.parse(binding), Set(parsed.targets) == permitted { return }
        do {
            let updated = try RouteBinding(username: Self.username(current), targets: permitted).encoded()
            try store.updateBinding(account: account, binding: updated)
        } catch {
            try? store.delete(account: account)
        }
    }

    private static func bindingMatches(_ saved: String, selection: SessionRouteSelection, kind: SecretKind) -> Bool {
        if kind == .ssh { return saved == binding(for: selection.actual, kind: .ssh) }
        return authorizedTargets(saved, in: selection.original).contains(routeTarget(selection))
    }

    private static func authorizedTargets(_ saved: String, in profile: ConnectionProfile) -> Set<String> {
        let permitted = permittedTargets(profile)
        if let bound = RouteBinding.parse(saved) {
            guard bound.username == username(profile) else { return [] }
            return permitted.intersection(bound.targets)
        }
        // A pre-routing keychain entry authorizes only the original profile's implicit endpoint.
        guard saved == binding(for: profile) else { return [] }
        let oldTarget = routeTarget(SessionRouteSelection(original: profile))
        return permitted.contains(oldTarget) ? [oldTarget] : []
    }

    public func remove(for profileID: UUID, kind: SecretKind = .rdp) {
        try? store.delete(account: Self.account(for: profileID, kind: kind))
    }

    /// Both passwords of a connection, e.g. when it is deleted.
    public func removeAll(for profileID: UUID) {
        for kind in SecretKind.allCases { remove(for: profileID, kind: kind) }
    }
}

/// Generic passwords in the user's login keychain, service `local.leordp.LeoRDP` (the app's earlier
/// name, kept so passwords saved before the rename stay found).
/// The binding goes into `kSecAttrGeneric`, which is readable without the secret.
public struct KeychainSecretStore: SecretStore {
    public static let defaultService = "local.leordp.LeoRDP"

    public let service: String
    private let allowsPrompts: Bool
    private static let dataAccessLock = NSLock()

    public init(service: String = KeychainSecretStore.defaultService, allowsPrompts: Bool = true) {
        self.service = service
        self.allowsPrompts = allowsPrompts
    }

    private func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    private func readQuery(_ account: String, interactive: Bool) -> [String: Any] {
        var result = query(account)
        if !interactive {
            // Classic file-keychain ACLs can ignore LAContext.interactionNotAllowed.
            result[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
        }
        return result
    }

    /// The classic file keychain can ignore the per-query UI policy. Scope the
    /// legacy interaction switch to one read, and serialize it with ACL operations.
    /// A silent request must never wait for someone to answer a different prompt.
    static func withKeychainAccess<Value>(interactive: Bool,
                                                   _ operation: () throws -> Value) throws -> Value {
        if interactive {
            return try dataAccessLock.withLock(operation)
        }

        guard dataAccessLock.try() else { throw SecretStoreError(status: errSecInteractionNotAllowed) }
        defer { dataAccessLock.unlock() }
        var previous = DarwinBoolean(true)
        let current = SecKeychainGetUserInteractionAllowed(&previous)
        guard current == errSecSuccess else { throw SecretStoreError(status: current) }
        let setStatus = SecKeychainSetUserInteractionAllowed(false)
        guard setStatus == errSecSuccess else { throw SecretStoreError(status: setStatus) }
        defer { _ = SecKeychainSetUserInteractionAllowed(previous.boolValue) }
        return try operation()
    }

    public func read(account: String) throws -> (password: String, binding: String)? {
        try readEntry(account: account).map { ($0.password, $0.metadata.binding) }
    }

    public func read(account: String, intent: SecretReadIntent) throws -> (password: String, binding: String)? {
        if intent == .unattended, allowsPrompts {
            return try KeychainSecretStore(service: service, allowsPrompts: false).read(account: account)
        }
        return try read(account: account)
    }

    public func readEntry(account: String) throws -> SecretEntry? {
        var query = readQuery(account, interactive: allowsPrompts)
        query[kSecReturnData as String] = true
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = try Self.withKeychainAccess(interactive: allowsPrompts) {
            SecItemCopyMatching(query as CFDictionary, &result)
        }
        // With UI disabled the classic ACL can report AuthFailed for an untrusted
        // signature. Treat that silent result as an authorization retry condition.
        if !allowsPrompts && status == errSecAuthFailed {
            throw SecretStoreError(status: errSecInteractionNotAllowed)
        }
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw SecretStoreError(status: status) }
        guard let item = result as? [String: Any],
              let data = item[kSecValueData as String] as? Data,
              let password = String(data: data, encoding: .utf8) else { return nil }
        return SecretEntry(password: password, metadata: Self.metadata(item))
    }

    public func binding(account: String) throws -> String? {
        try metadata(account: account)?.binding
    }

    public func metadata(account: String) throws -> SecretMetadata? {
        var query = readQuery(account, interactive: false)
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        // Attribute-only queries are independent of an outstanding ACL prompt.
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw SecretStoreError(status: status) }
        guard let item = result as? [String: Any] else { return nil }
        return Self.metadata(item)
    }

    public func write(account: String, password: String, binding: String, label: String) throws {
        try write(account: account, password: password, binding: binding, label: label, interactive: true)
    }

    func write(account: String, password: String, binding: String, label: String, interactive: Bool) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: Data(password.utf8),
            kSecAttrGeneric as String: Data(binding.utf8),
            kSecAttrLabel as String: label,
            kSecAttrDescription as String: "Soleil 远程桌面密码",
        ]
        let status = try Self.withKeychainAccess(interactive: interactive) {
            let status = SecItemUpdate(readQuery(account, interactive: interactive) as CFDictionary, attributes as CFDictionary)
            guard status == errSecItemNotFound else { return status }
            let item = query(account).merging(attributes) { $1 }
            return SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw SecretStoreError(status: status) }
    }

    public func updateBinding(account: String, binding: String) throws {
        let attributes = [kSecAttrGeneric as String: Data(binding.utf8)]
        let status = try Self.withKeychainAccess(interactive: true) {
            SecItemUpdate(query(account) as CFDictionary, attributes as CFDictionary)
        }
        guard status == errSecSuccess else { throw SecretStoreError(status: status) }
    }

    public func delete(account: String) throws {
        let status = try Self.withKeychainAccess(interactive: true) {
            SecItemDelete(query(account) as CFDictionary)
        }
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw SecretStoreError(status: status)
        }
    }

    private static func metadata(_ item: [String: Any]) -> SecretMetadata {
        let binding = (item[kSecAttrGeneric as String] as? Data)
            .flatMap { String(data: $0, encoding: .utf8) } ?? ""
        return SecretMetadata(binding: binding, modifiedAt: item[kSecAttrModificationDate as String] as? Date)
    }
}

/// For tests and previews.
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: (password: String, binding: String, label: String)] = [:]

    public init() {}

    public func read(account: String) throws -> (password: String, binding: String)? {
        lock.withLock { items[account].map { ($0.password, $0.binding) } }
    }

    public func binding(account: String) throws -> String? {
        lock.withLock { items[account]?.binding }
    }

    public func write(account: String, password: String, binding: String, label: String) throws {
        lock.withLock { items[account] = (password, binding, label) }
    }

    public func delete(account: String) throws {
        _ = lock.withLock { items.removeValue(forKey: account) }
    }

    public func updateBinding(account: String, binding: String) throws {
        lock.withLock {
            items[account]?.binding = binding
        }
    }

    public func label(account: String) -> String? {
        lock.withLock { items[account]?.label }
    }
}
