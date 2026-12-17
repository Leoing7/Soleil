import Foundation

extension SystemShortcutOptions {
    public static let modeEnvironmentKey = "SOLEIL_SYSTEM_SHORTCUTS"
    public static let groupsEnvironmentKey = "SOLEIL_SYSTEM_SHORTCUT_GROUPS"

    func engineEnvironment(deviceIconID: String, sound: DeviceOptions.SoundPlayback) -> [String: String] {
        let mode = resolvedMode(deviceIconID: deviceIconID)
        var enabled = SystemShortcutGroup.allCases.filter(groups.contains).map(\.engineToken)
        if groups.contains(.media), sound != .local { enabled.append("media-volume") }
        return [
            Self.modeEnvironmentKey: mode.rawValue,
            Self.groupsEnvironmentKey: enabled.joined(separator: ","),
        ]
    }
}

private extension SystemShortcutGroup {
    var engineToken: String {
        switch self {
        case .appSwitcher: "app-switcher"
        case .spotlight: "spotlight"
        case .appMenu: "app-menu"
        case .missionControl: "mission-control"
        case .screenshot: "screenshot"
        case .media: "media"
        }
    }
}

public enum SystemShortcutPermission: Equatable, Sendable {
    case authorized, notAuthorized, unavailable

    /// Runs the same bundled helper executable as a session, using a local, nonprompting command.
    public static func check(bundledExecutable: URL) async -> Self {
        guard let output = await DiagnosticProcess.run(bundledExecutable, ["--soleil-shortcut-permission"],
                                                       timeout: .seconds(2), maxBytes: 32),
              output.status == 0 else { return .unavailable }
        switch output.text.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "trusted": return .authorized
        case "untrusted": return .notAuthorized
        default: return .unavailable
        }
    }
}
