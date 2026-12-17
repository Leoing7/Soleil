import Foundation
import Security

/// One saved password as the settings list shows it. Built from the keychain item's
/// attributes only (account, label, binding), never the secret, so listing never prompts.
public struct SavedPasswordEntry: Identifiable, Hashable, Sendable {
    public let account: String
    public let label: String
    public let binding: String

    public init(account: String, label: String, binding: String) {
        self.account = account
        self.label = label
        self.binding = binding
    }

    public var id: String { account }
    public var kind: SecretKind {
        account.hasSuffix(".ssh") || sshHostAlias != nil || noteID != nil ? .ssh : .rdp
    }

    /// The device it belongs to: the account is the connection UUID, plus ".ssh" for SSH.
    public var profileID: UUID? {
        if sshHostAlias != nil || noteID != nil { return nil }
        return UUID(uuidString: kind == .ssh ? String(account.dropLast(4)) : account)
    }

    /// The SSH tool's host (`ssh-host:<alias>`), when the password is one.
    public var sshHostAlias: String? {
        account.hasPrefix(SSHHostCommand.secretPrefix) ? String(account.dropFirst(SSHHostCommand.secretPrefix.count)) : nil
    }

    /// The notebook entry (`ssh-note:<uuid>`), when the password is one.
    public var noteID: UUID? {
        account.hasPrefix(NotebookItem.secretPrefix) ? UUID(uuidString: String(account.dropFirst(NotebookItem.secretPrefix.count))) : nil
    }

    /// What the password is for: "leo@192.168.50.50:3389", "leo · 局域网 192.168.50.50:3389、…"
    /// for a route binding, or the SSH server.
    public var summary: String {
        if binding.hasPrefix("ssh:") { return String(binding.dropFirst(4)) }
        if let routes = RouteBindingSummary.parse(binding) {
            let targets = routes.endpoints.isEmpty ? "" : " · " + routes.endpoints.joined(separator: "、")
            return routes.username + targets
        }
        return binding
    }
}

/// Reads the route binding SavedPasswords writes ("routes-v1:" + base64 JSON with the user name
/// and base64 JSON targets), for display only.
enum RouteBindingSummary {
    struct Routes: Decodable {
        let username: String
        let targets: [String]
    }

    struct Target: Decodable {
        let endpoint: String
        let tunnel: SSHTunnelOptions?
    }

    static func parse(_ binding: String) -> (username: String, endpoints: [String])? {
        let prefix = "routes-v1:"
        guard binding.hasPrefix(prefix), let data = Data(base64Encoded: String(binding.dropFirst(prefix.count))),
              let routes = try? JSONDecoder().decode(Routes.self, from: data) else { return nil }
        let endpoints = routes.targets.compactMap { text -> String? in
            guard let data = Data(base64Encoded: text),
                  let target = try? JSONDecoder().decode(Target.self, from: data) else { return nil }
            guard let tunnel = target.tunnel else { return target.endpoint }
            return "\(tunnel.summary) → \(target.endpoint)"
        }
        return (routes.username, endpoints)
    }
}

public enum SavedPasswordList {
    /// Entries whose device is gone: not in `known` (saved and temporary devices), or with an
    /// account that is not a device's.
    /// SSH tool passwords are orphans when their host (`sshHosts`, aliases in ~/.ssh/config) or
    /// notebook entry (`notes`) is gone.
    public static func orphans(_ entries: [SavedPasswordEntry], known: Set<UUID>,
                               sshHosts: Set<String> = [], notes: Set<UUID> = []) -> [SavedPasswordEntry] {
        entries.filter { isOrphan($0, known: known, sshHosts: sshHosts, notes: notes) }
    }

    public static func isOrphan(_ entry: SavedPasswordEntry, known: Set<UUID>,
                                sshHosts: Set<String> = [], notes: Set<UUID> = []) -> Bool {
        if let alias = entry.sshHostAlias { return !sshHosts.contains(alias) }
        if let note = entry.noteID { return !notes.contains(note) }
        return entry.profileID.map { !known.contains($0) } ?? true
    }
}

extension KeychainSecretStore {
    /// Every Soleil item's attributes, without the secrets (no keychain prompt).
    public func entries() throws -> [SavedPasswordEntry] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess else { throw SecretStoreError(status: status) }
        let items = result as? [[String: Any]] ?? []
        return items.compactMap { item in
            guard let account = item[kSecAttrAccount as String] as? String else { return nil }
            let binding = (item[kSecAttrGeneric as String] as? Data).flatMap { String(data: $0, encoding: .utf8) } ?? ""
            return SavedPasswordEntry(account: account, label: item[kSecAttrLabel as String] as? String ?? "",
                                      binding: binding)
        }
        .sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
    }
}
