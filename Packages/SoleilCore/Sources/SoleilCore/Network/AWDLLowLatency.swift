import Darwin
import Foundation

/// Wi-Fi low-latency mode: while a remote session runs over Wi-Fi, keep `awdl0` (Apple Wireless Direct Link,
/// used by AirDrop, AirPlay, Sidecar, Universal Control and iPhone Mirroring) down. Its periodic channel
/// hops take the Wi-Fi radio off the network's channel and add latency spikes to every packet.
///
/// Soleil may only run the two `ifconfig` commands below as root, through a sudoers rule the user installs
/// once with an administrator password. No password is ever stored or seen by Soleil.
public enum AWDLLowLatency {
    public static let interfaceName = "awdl0"
    public static let ifconfigPath = "/sbin/ifconfig"
    public static let sudoPath = "/usr/bin/sudo"
    public static let sudoersPath = "/etc/sudoers.d/soleil-awdl"

    public enum Action: Equatable, Sendable {
        case none
        /// Bring `awdl0` down.
        case disable
        /// Bring `awdl0` back up: Soleil took it down and no longer needs it down.
        case restore
    }

    /// What to do now.
    /// - Parameters:
    ///   - enabled: the setting is on.
    ///   - ready: the sudoers rule is installed.
    ///   - sessionActive: at least one remote session runs.
    ///   - onWiFi: the network path in use is Wi-Fi.
    ///   - awdlUp: whether `awdl0` is up now; nil when it cannot be read.
    ///   - disabledByUs: Soleil took `awdl0` down and has not restored it yet.
    public static func action(enabled: Bool, ready: Bool, sessionActive: Bool, onWiFi: Bool,
                              awdlUp: Bool?, disabledByUs: Bool) -> Action {
        if enabled && ready && sessionActive && onWiFi {
            // macOS brings the interface back whenever AirDrop and the like ask for it.
            return awdlUp == true ? .disable : .none
        }
        return disabledByUs ? .restore : .none
    }

    /// The `ifconfig` arguments for an action.
    public static func ifconfigArguments(_ action: Action) -> [String]? {
        switch action {
        case .none: return nil
        case .disable: return [interfaceName, "down"]
        case .restore: return [interfaceName, "up"]
        }
    }

    /// The sudoers rule: this user may run exactly these two commands as root without a password.
    /// Nil for a user name sudoers could read as anything other than a plain name.
    public static func sudoersRule(user: String) -> String? {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-")
        guard !user.isEmpty, user.count <= 64, !user.hasPrefix("-"),
              user.unicodeScalars.allSatisfy(allowed.contains) else { return nil }
        let command = "\(ifconfigPath) \(interfaceName)"
        return "\(user) ALL=(root) NOPASSWD: \(command) down, \(command) up"
    }

    /// Run once as root: validate the rule with visudo, then install it 0440 root:wheel.
    public static func installScript(rule: String) -> String {
        [
            "set -e",
            "t=$(/usr/bin/mktemp /tmp/soleil-awdl.XXXXXX)",
            "/usr/bin/printf '%s\\n' '\(rule)' > \"$t\"",
            "/usr/sbin/visudo -cf \"$t\" >/dev/null",
            "/usr/bin/install -m 0440 -o root -g wheel \"$t\" \(sudoersPath)",
            "/bin/rm -f \"$t\"",
        ].joined(separator: "; ")
    }

    /// Run once as root: remove the rule and leave `awdl0` up.
    public static var uninstallScript: String {
        "/bin/rm -f \(sudoersPath); \(ifconfigPath) \(interfaceName) up"
    }

    /// AppleScript source that runs a shell script with the system's administrator prompt.
    public static func administratorAppleScript(_ shellScript: String) -> String {
        let escaped = shellScript.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        return "do shell script \"\(escaped)\" with administrator privileges"
    }

    /// Whether `awdl0` is up and running; nil when the interface list cannot be read.
    public static func interfaceIsUp() -> Bool? {
        var addresses: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&addresses) == 0, let addresses else { return nil }
        defer { freeifaddrs(addresses) }
        let required = UInt32(IFF_UP | IFF_RUNNING)
        var current: UnsafeMutablePointer<ifaddrs>? = addresses
        while let item = current {
            if String(cString: item.pointee.ifa_name) == interfaceName {
                return item.pointee.ifa_flags & required == required
            }
            current = item.pointee.ifa_next
        }
        return false
    }
}
