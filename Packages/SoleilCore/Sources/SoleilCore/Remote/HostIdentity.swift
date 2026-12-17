import CryptoKit
import Foundation
import Security

/// The RDP certificates the bundled FreeRDP 3.33.1 engine trusted, one PEM per
/// endpoint in `~/.config/freerdp/server/<host>_<port>.pem` (`freerdp_certificate_data_hash_`).
public enum RDPCertificateStore {
    public static var defaultDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/freerdp/server", isDirectory: true)
    }

    /// `<host>_<port>.pem`, lowercased, `:` → `.`, `/` and `\` → `_`, as FreeRDP names it.
    public static func fileName(host: String, port: Int) -> String {
        let raw = "\(host)_\(port).pem"
        return String(raw.map { character -> Character in
            switch character {
            case ":": return "."
            case "/", "\\": return "_"
            default: return character
            }
        }).lowercased()
    }

    public struct Certificate: Equatable, Sendable {
        public var host: String
        public var port: Int
        public var fileURL: URL
        /// SHA-256 of the DER, `aa:bb:…` like FreeRDP prints it.
        public var fingerprint: String
        public var subject: String
        public var issuer: String
        public var notBefore: Date?
        public var notAfter: Date?
    }

    public static func certificate(host: String, port: Int, directory: URL = defaultDirectory) -> Certificate? {
        let url = directory.appendingPathComponent(fileName(host: host, port: port))
        guard let pem = try? String(contentsOf: url, encoding: .utf8), let der = firstCertificateDER(in: pem)
        else { return nil }
        var certificate = Certificate(host: host, port: port, fileURL: url, fingerprint: fingerprint(der: der),
                                      subject: "", issuer: "")
        if let parsed = SecCertificateCreateWithData(nil, der as CFData) {
            certificate.subject = SecCertificateCopySubjectSummary(parsed) as String? ?? ""
            let keys = [kSecOIDX509V1IssuerName, kSecOIDX509V1ValidityNotBefore, kSecOIDX509V1ValidityNotAfter]
            if let values = SecCertificateCopyValues(parsed, keys as CFArray, nil) as? [String: [String: Any]] {
                certificate.issuer = names(values[kSecOIDX509V1IssuerName as String]?[kSecPropertyKeyValue as String])
                certificate.notBefore = date(values[kSecOIDX509V1ValidityNotBefore as String]?[kSecPropertyKeyValue as String])
                certificate.notAfter = date(values[kSecOIDX509V1ValidityNotAfter as String]?[kSecPropertyKeyValue as String])
            }
        }
        return certificate
    }

    /// Removes the stored certificate; the next connection handles it by the certificate policy.
    public static func forget(host: String, port: Int, directory: URL = defaultDirectory) throws {
        let url = directory.appendingPathComponent(fileName(host: host, port: port))
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        try FileManager.default.removeItem(at: url)
    }

    static func firstCertificateDER(in pem: String) -> Data? {
        guard let begin = pem.range(of: "-----BEGIN CERTIFICATE-----"),
              let end = pem.range(of: "-----END CERTIFICATE-----", range: begin.upperBound..<pem.endIndex)
        else { return nil }
        let body = pem[begin.upperBound..<end.lowerBound].filter { !$0.isWhitespace }
        return Data(base64Encoded: String(body))
    }

    public static func fingerprint(der: Data) -> String {
        SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined(separator: ":")
    }

    private static func names(_ value: Any?) -> String {
        guard let parts = value as? [[String: Any]] else { return "" }
        let common = parts.first { ($0[kSecPropertyKeyLabel as String] as? String) == "2.5.4.3" }
        if let name = common?[kSecPropertyKeyValue as String] as? String { return name }
        return parts.compactMap { $0[kSecPropertyKeyValue as String] as? String }.joined(separator: ", ")
    }

    private static func date(_ value: Any?) -> Date? {
        if let number = value as? NSNumber { return Date(timeIntervalSinceReferenceDate: number.doubleValue) }
        return value as? Date
    }

    /// The endpoint and leaf fingerprint offered during certificate verification.
    public struct Change: Equatable, Sendable {
        public var host: String
        public var port: Int
        public var fingerprint: String

        public func matchesRecorded(_ recorded: String) -> Bool {
            func digest(_ value: String) -> String {
                value.filter { $0 != ":" && !$0.isWhitespace }.lowercased()
            }
            return !fingerprint.isEmpty && digest(fingerprint) == digest(recorded)
        }
    }

    public enum VerificationIssue: Equatable, Sendable {
        case untrusted(Change)
        case changed(Change)
    }

    public static func verificationIssue(inLog lines: [String]) -> VerificationIssue? {
        var candidate: (host: String, port: Int, changed: Bool)?
        var issue: VerificationIssue?
        for line in lines {
            // FreeRDP 3.33.1 names these the other way around in its human-readable text.
            let newRecord = line.range(of: "The host key for ").flatMap { start in
                line.range(of: " has changed", range: start.upperBound..<line.endIndex).map { end in
                    line[start.upperBound..<end.lowerBound]
                }
            }
            let replacedRecord = line.range(of: "New host key for ").map { line[$0.upperBound...] }
            if let address = replacedRecord ?? newRecord {
                candidate = nil
                if let colon = address.lastIndex(of: ":"), let port = Int(address[address.index(after: colon)...]) {
                    candidate = (String(address[..<colon]), port, replacedRecord != nil)
                }
            }
            if let candidate, let range = line.range(of: "The fingerprint for the host key sent by the remote host is ") {
                let value = line[range.upperBound...].trimmingCharacters(in: .whitespaces)
                guard !value.isEmpty else { continue }
                let certificate = Change(host: candidate.host, port: candidate.port, fingerprint: value.lowercased())
                issue = candidate.changed ? .changed(certificate) : .untrusted(certificate)
            }
        }
        return issue
    }

    public static func change(inLog lines: [String]) -> Change? {
        guard case let .changed(change) = verificationIssue(inLog: lines) else { return nil }
        return change
    }

    /// The endpoints the engine connects to for this device: each route's RDP address, or the
    /// tunnel's local port.
    public static func endpoints(for profile: ConnectionProfile) -> [(host: String, port: Int)] {
        var seen = Set<String>()
        var result: [(host: String, port: Int)] = []
        for selection in SessionRouteSelection.choices(for: profile) {
            let actual = selection.actual
            let endpoint: (host: String, port: Int) = actual.tunnel.enabled
                ? ("127.0.0.1", SSHTunnelCommand.preferredLocalPort(for: profile.id))
                : (actual.host.trimmingCharacters(in: .whitespaces), actual.port)
            if seen.insert(fileName(host: endpoint.host, port: endpoint.port)).inserted { result.append(endpoint) }
        }
        return result
    }
}

/// SSH host keys in `~/.ssh/known_hosts`, through `ssh-keygen` so hashed names work.
public enum KnownHosts {
    public static var defaultFile: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh/known_hosts")
    }

    /// `host` for port 22, else `[host]:port`, as ssh writes it.
    public static func name(host: String, port: Int?) -> String {
        guard let port, port != 22 else { return host }
        return "[\(host)]:\(port)"
    }

    public struct Key: Equatable, Hashable, Sendable {
        public var type: String
        public var fingerprint: String
    }

    /// Parses `ssh-keygen -l -F <name>`: comment lines, then `<name> <TYPE> SHA256:…`.
    public static func parse(_ output: String) -> [Key] {
        var keys: [Key] = []
        for line in output.split(whereSeparator: \.isNewline) where !line.hasPrefix("#") {
            let fields = line.split(separator: " ", omittingEmptySubsequences: true)
            guard let index = fields.firstIndex(where: { $0.hasPrefix("SHA256:") || $0.hasPrefix("MD5:") }), index > 0
            else { continue }
            let key = Key(type: String(fields[index - 1]), fingerprint: String(fields[index]))
            if !keys.contains(key) { keys.append(key) }
        }
        return keys
    }

    public static func keys(host: String, port: Int?, file: URL = defaultFile,
                            keygen: URL = URL(fileURLWithPath: "/usr/bin/ssh-keygen")) async -> [Key] {
        guard FileManager.default.fileExists(atPath: file.path), SSHTunnelOptions.isSafeWord(host) else { return [] }
        let output = try? await RemoteCommandRunner.run(arguments: ["-l", "-F", name(host: host, port: port), "-f", file.path],
                                                        timeout: .seconds(10), executableURL: keygen)
        return output.map { parse($0.text) } ?? []
    }

    /// `ssh-keygen -R`, which keeps the previous file as `known_hosts.old`.
    public static func forget(host: String, port: Int?, file: URL = defaultFile,
                              keygen: URL = URL(fileURLWithPath: "/usr/bin/ssh-keygen")) async throws {
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        guard SSHTunnelOptions.isSafeWord(host) else { throw CocoaError(.fileWriteInvalidFileName) }
        let output: RemoteCommandOutput
        do {
            output = try await RemoteCommandRunner.run(arguments: ["-R", name(host: host, port: port), "-f", file.path],
                                                       timeout: .seconds(10), executableURL: keygen)
        } catch {
            throw CocoaError(.fileWriteUnknown, userInfo: [NSLocalizedDescriptionKey: error.message])
        }
        guard output.succeeded else {
            throw CocoaError(.fileWriteUnknown,
                             userInfo: [NSLocalizedDescriptionKey: output.stderr.last ?? "ssh-keygen -R 没有成功"])
        }
    }

    /// The key ssh was offered when it refused a changed host key:
    /// "The fingerprint for the ED25519 key sent by the remote host is" + "SHA256:….".
    public static func offeredKey(inStderr lines: [String]) -> Key? {
        let cleaned = lines.map { line -> String in
            var text = line
            if text.hasPrefix("[ssh] ") { text.removeFirst(6) }
            return text.trimmingCharacters(in: .whitespaces)
        }
        guard let index = cleaned.firstIndex(where: { $0.contains("key sent by the remote host is") }) else { return nil }
        let header = cleaned[index]
        let type = header.range(of: "fingerprint for the ").flatMap { start in
            header.range(of: " key sent", range: start.upperBound..<header.endIndex).map {
                String(header[start.upperBound..<$0.lowerBound])
            }
        } ?? ""
        let rest = cleaned[(index + 1)...].first { $0.hasPrefix("SHA256:") || $0.hasPrefix("MD5:") }
        guard var fingerprint = rest else { return nil }
        if fingerprint.hasSuffix(".") { fingerprint.removeLast() }
        return Key(type: type, fingerprint: fingerprint)
    }

    /// Whether ssh refused because the host key changed.
    public static func refusedChangedKey(_ lines: [String]) -> Bool {
        lines.contains { $0.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") || $0.contains("Host key verification failed") }
    }
}
