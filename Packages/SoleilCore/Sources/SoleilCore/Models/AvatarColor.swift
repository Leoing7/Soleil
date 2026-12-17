import Foundation

/// The colour of a machine's badge on cards and in lists (remote desktops and SSH hosts).
/// A machine without one (`nil`) gets an automatic colour.
public enum AvatarColor: String, Codable, CaseIterable, Hashable, Sendable {
    case coral, jade, lilac, sky, amber, emerald, vermilion, indigo

    public var title: String {
        switch self {
        case .coral: "珊瑚粉"
        case .jade: "碧玉青"
        case .lilac: "丁香紫"
        case .sky: "晴空蓝"
        case .amber: "暖琥珀"
        case .emerald: "翡翠绿"
        case .vermilion: "绯红橙"
        case .indigo: "靛蓝紫"
        }
    }

    /// The bright shade (used on dark surfaces) and the deep one (on light surfaces).
    /// The automatic Dock icon runs from the first to the second.
    public var rgb: (bright: UInt32, deep: UInt32) {
        switch self {
        case .coral: (0xF27B9B, 0xD6436B)
        case .jade: (0x3CD0B4, 0x13967E)
        case .lilac: (0xB388FF, 0x7C4DDB)
        case .sky: (0x5AA9FF, 0x1F74D6)
        case .amber: (0xF5A65B, 0xC26A12)
        case .emerald: (0x52D17C, 0x1F9447)
        case .vermilion: (0xF47A60, 0xD24A2C)
        case .indigo: (0x7C8CFF, 0x4A5BE0)
        }
    }

    /// An SSH host's automatic colour: the same for the same name on every Mac and at every launch
    /// (FNV-1a over the lowercased UTF-8; Swift's own hash changes per process).
    public static func automatic(forName name: String) -> AvatarColor {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in name.lowercased().utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01b3
        }
        return allCases[Int(hash % UInt64(allCases.count))]
    }

    /// A remote desktop's automatic colour, by what it is: Windows PCs sky, Macs indigo, Linux and
    /// servers jade, cloud hosts amber. The system set or detected for the SSH server wins over the icon.
    public static func automatic(forDevice profile: ConnectionProfile) -> AvatarColor {
        switch profile.remoteSystem {
        case .windows: return .sky
        case .macOS: return .indigo
        case .linux: return .jade
        case nil: break
        }
        switch profile.iconID {
        case "macmini", "macstudio": return .indigo
        case "server": return .jade
        case "cloud": return .amber
        default: return .sky
        }
    }
}

extension ConnectionProfile {
    /// The chosen colour, else the automatic one.
    public var effectiveAvatarColor: AvatarColor { avatarColor ?? .automatic(forDevice: self) }
}
