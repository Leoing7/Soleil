import Darwin
import Foundation
import Network

/// An authenticated forward belongs to one exact saved transport and RDP destination.
public struct SSHTunnelReuseKey: Hashable, Sendable {
    public let profileID: UUID
    private let routeID: UUID?
    private let rdpEndpoint: String
    private let ssh: SSHTunnelOptions
    private let security: SecurityOptions
    private let sshTuning: [String]

    public init?(_ selection: SessionRouteSelection) {
        let profile = selection.actual
        guard profile.tunnel.enabled, profile.tunnel.authentication != .password else { return nil }
        profileID = profile.id
        routeID = selection.route?.id
        rdpEndpoint = SavedPasswords.binding(for: profile)
        ssh = profile.tunnel
        security = profile.security
        sshTuning = profile.experience.networkTuning.sshArguments
    }
}

extension SSHTunnelCommand {
    /// Unattended connections use explicit, literal endpoints and only ordinary public-key
    /// authentication. A separate safety check rules out a materially different normal ssh config.
    public static func prewarmArguments(for selection: SessionRouteSelection, localPort: Int, controlPath: String) -> [String]? {
        let profile = selection.actual
        let options = profile.tunnel
        guard SSHTunnelReuseKey(selection) != nil, options.trimmedJumpHosts.isEmpty,
              let port = options.port, (1...65535).contains(port),
              SSHTunnelOptions.isSafeWord(options.trimmedUsername),
              IPv4Address(parsing: options.trimmedHost) != nil || IPv6Address(options.trimmedHost) != nil,
              options.validationIssues().isEmpty else { return nil }
        return [
            "-F", "/etc/ssh/ssh_config",
            "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
            "-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no",
            "-o", "PreferredAuthentications=publickey", "-o", "IdentityAgent=none",
            "-o", "SecurityKeyProvider=none",
            "-o", "IgnoreUnknown=UseKeychain", "-o", "UseKeychain=no",
            "-o", "ProxyCommand=none", "-o", "ProxyJump=none",
        ] + arguments(for: options, localPort: localPort, targetHost: profile.host, targetPort: profile.port,
                      controlPath: controlPath, networkTuning: profile.experience.networkTuning)
    }

}

/// Metadata-only proof that the local inputs of a vetted SSH route are unchanged.
public struct SSHTunnelReuseRevision: Equatable, Sendable {
    struct Revision: Equatable, Sendable {
        let path: String
        let device: Int64
        let inode: UInt64
        let size: Int64
        let modifiedSeconds: Int64
        let modifiedNanoseconds: Int64
        let changedSeconds: Int64
        let changedNanoseconds: Int64

        static func capture(_ path: String) -> Self? {
            var info = stat()
            if stat(path, &info) == 0 { return Self(path: path, info: info) }
            return errno == ENOENT ? Self(path: path, info: nil) : nil
        }

        init(path: String, info: stat?) {
            self.path = path
            device = info.map { Int64($0.st_dev) } ?? -1
            inode = info.map { UInt64($0.st_ino) } ?? 0
            size = info?.st_size ?? 0
            modifiedSeconds = info.map { Int64($0.st_mtimespec.tv_sec) } ?? 0
            modifiedNanoseconds = info.map { Int64($0.st_mtimespec.tv_nsec) } ?? 0
            changedSeconds = info.map { Int64($0.st_ctimespec.tv_sec) } ?? 0
            changedNanoseconds = info.map { Int64($0.st_ctimespec.tv_nsec) } ?? 0
        }
    }

    private let inputs: [Revision]

    public static func capture(for profile: ConnectionProfile) -> Self? {
        let options = profile.tunnel
        guard profile.tunnel.enabled, options.authentication != .password, options.trimmedJumpHosts.isEmpty,
              let port = options.port, (1...65535).contains(port), SSHTunnelOptions.isSafeWord(options.trimmedUsername),
              IPv4Address(parsing: options.trimmedHost) != nil || IPv6Address(options.trimmedHost) != nil else { return nil }
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh")
        let personalConfig = home.appendingPathComponent("config").path
        var info = stat()
        // User config can include arbitrary files, Match exec or route redirects.
        guard lstat(personalConfig, &info) != 0, errno == ENOENT else { return nil }

        var system = [Revision(path: personalConfig, info: nil)]
        var visited = Set<String>()
        guard vettedSystemConfig("/etc/ssh/ssh_config", optional: false, visited: &visited, revisions: &system)
        else { return nil }
        let keys = if options.authentication == .key {
            [options.trimmedIdentityFile]
        } else {
            ["id_dsa", "id_rsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk", "id_xmss"]
                .map { home.appendingPathComponent($0).path }
        }
        let paths = keys.flatMap { [$0, $0 + ".pub", $0 + "-cert.pub"] } + [
            home.appendingPathComponent("known_hosts").path,
            home.appendingPathComponent("known_hosts2").path,
            "/etc/ssh/ssh_known_hosts", "/etc/ssh/ssh_known_hosts2",
        ] + (ProcessInfo.processInfo.environment["SSH_AUTH_SOCK"].map { [$0] } ?? [])
        for path in paths {
            guard !path.isEmpty, let revision = Revision.capture(path) else { return nil }
            system.append(revision)
        }
        return Self(inputs: system)
    }

    private static func vettedSystemConfig(_ path: String, optional: Bool, visited: inout Set<String>,
                                           revisions: inout [Revision]) -> Bool {
        guard visited.insert(path).inserted else { return false }
        var info = stat()
        if lstat(path, &info) != 0 {
            guard optional, errno == ENOENT else { return false }
            revisions.append(Revision(path: path, info: nil))
            return true
        }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_uid == 0, info.st_mode & 0o022 == 0,
              info.st_size <= 65_536, let text = try? String(contentsOfFile: path, encoding: .utf8)
        else { return false }
        revisions.append(Revision(path: path, info: info))
        let inert: Set<String> = ["host", "sendenv", "hashknownhosts", "ignoreunknown", "usekeychain",
                                  "kexalgorithms", "ciphers", "macs", "hostkeyalgorithms",
                                  "pubkeyacceptedalgorithms", "casignaturealgorithms"]
        for line in text.split(whereSeparator: \.isNewline) {
            guard let part = line.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first
            else { continue }
            let fields = part.split(whereSeparator: \.isWhitespace)
            guard let keyword = fields.first?.lowercased() else { continue }
            if inert.contains(keyword) { continue }
            guard keyword == "include", fields.count == 2 else { return false }
            switch fields[1] {
            case "/etc/ssh/ssh_config.d/*":
                let folder = "/etc/ssh/ssh_config.d"
                var info = stat()
                if lstat(folder, &info) != 0 {
                    guard errno == ENOENT else { return false }
                    revisions.append(Revision(path: folder, info: nil))
                    continue
                }
                guard info.st_mode & S_IFMT == S_IFDIR, info.st_uid == 0, info.st_mode & 0o022 == 0,
                      let names = try? FileManager.default.contentsOfDirectory(atPath: folder), names.count <= 64
                else { return false }
                revisions.append(Revision(path: folder, info: info))
                for name in names.sorted() where !name.hasPrefix(".") {
                    guard vettedSystemConfig(folder + "/" + name, optional: false, visited: &visited,
                                             revisions: &revisions) else { return false }
                }
            case "/etc/ssh/crypto.conf":
                guard vettedSystemConfig(String(fields[1]), optional: true, visited: &visited,
                                         revisions: &revisions) else { return false }
            default: return false
            }
        }
        return true
    }
}
