import Foundation

/// An interactive `ssh` for a terminal app, from the connection's SSH settings.
/// The command file never contains a password: ssh asks in the terminal itself,
/// or rides on the session tunnel's login.
public enum SSHTerminal {
    public enum App: String, CaseIterable, Sendable {
        case terminal, iTerm, ghostty, custom

        public var title: String {
            switch self {
            case .terminal: return "终端"
            case .iTerm: return "iTerm"
            case .ghostty: return "Ghostty"
            case .custom: return "其他应用"
            }
        }

        public var bundleIdentifier: String? {
            switch self {
            case .terminal: return "com.apple.Terminal"
            case .iTerm: return "com.googlecode.iterm2"
            case .ghostty: return "com.mitchellh.ghostty"
            case .custom: return nil
            }
        }
    }

    /// `ssh -t …`: no `-N`, no port forwards. With `controlPath` it reuses the session's login.
    public static func arguments(for options: SSHTunnelOptions, reusing controlPath: String? = nil) -> [String] {
        var args = ["-t"] + SSHTunnelCommand.commonArguments
        if let controlPath {
            args += ["-o", "ControlMaster=no", "-o", "ControlPath=\(controlPath)"]
        } else {
            switch options.authentication {
            case .automatic:
                break
            case .key:
                args += ["-o", "IdentitiesOnly=yes", "-i", options.trimmedIdentityFile]
            case .password:
                args += ["-o", "PubkeyAuthentication=no",
                         "-o", "PreferredAuthentications=password,keyboard-interactive"]
            }
        }
        return args + SSHTunnelCommand.targetArguments(for: options) + [options.trimmedHost]
    }

    /// A `/bin/sh` script that removes itself and its folder, then runs the command.
    public static func script(executable: String = SSHTunnelCommand.executablePath, arguments: [String],
                              title: String) -> String {
        let command = ([executable] + arguments).map(shellQuote).joined(separator: " ")
        return """
        #!/bin/sh
        rm -rf -- "$(dirname -- "$0")"
        printf '\\033]0;%s\\007' \(shellQuote(title))
        exec \(command)

        """
    }

    public static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\"'\"'") + "'"
    }

    /// Writes `script` as `<name>.command` (0700) into a new 0700 folder under `base`.
    public static func writeCommandFile(_ script: String, name: String,
                                        in base: URL = FileManager.default.temporaryDirectory) throws -> URL {
        let folder = base.appendingPathComponent("Soleil-SSH-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let safe = name.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) || $0 == "-" ? String($0) : "_" }
            .joined()
        let url = folder.appendingPathComponent((safe.isEmpty ? "ssh" : safe) + ".command")
        try Data(script.utf8).write(to: url, options: .withoutOverwriting)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
        return url
    }
}
