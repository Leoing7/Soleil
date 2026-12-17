import Foundation

public enum KeyboardMode: String, Codable, CaseIterable, Hashable, Sendable {
    case scancode, text

    public var title: String {
        switch self {
        case .scancode: "按键"
        case .text: "文字"
        }
    }
}

public enum SystemShortcutMode: String, Codable, CaseIterable, Hashable, Sendable {
    case off, fullscreen, focused

    public var title: String {
        switch self {
        case .off: "关"
        case .fullscreen: "只在全屏时"
        case .focused: "会话窗口在最前面时"
        }
    }
}

public enum SystemShortcutGroup: String, Codable, CaseIterable, Hashable, Sendable {
    case appSwitcher, spotlight, appMenu, missionControl, screenshot, media

    public var title: String {
        switch self {
        case .appSwitcher: "切换 App"
        case .spotlight: "聚焦搜索"
        case .appMenu: "App 菜单"
        case .missionControl: "调度中心和桌面"
        case .screenshot: "截屏"
        case .media: "媒体键"
        }
    }
}

public struct SystemShortcutOptions: Codable, Hashable, Sendable {
    public static let defaultGroups: Set<SystemShortcutGroup> = [.appSwitcher, .spotlight, .appMenu]

    /// A nil mode uses the default for this device.
    public var mode: SystemShortcutMode?
    public var groups: Set<SystemShortcutGroup>

    public init(mode: SystemShortcutMode? = nil, groups: Set<SystemShortcutGroup> = Self.defaultGroups) {
        self.mode = mode
        self.groups = groups
    }

    public func resolvedMode(deviceIconID: String) -> SystemShortcutMode {
        mode ?? (["macmini", "macstudio"].contains(deviceIconID) ? .fullscreen : .off)
    }

    enum CodingKeys: String, CodingKey { case mode, groups }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        mode = try? values.decodeIfPresent(SystemShortcutMode.self, forKey: .mode)
        let names = try values.decodeIfPresent([String].self, forKey: .groups)
        groups = names.map { Set($0.compactMap(SystemShortcutGroup.init(rawValue:))) } ?? Self.defaultGroups
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encodeIfPresent(mode, forKey: .mode)
        try values.encode(SystemShortcutGroup.allCases.filter(groups.contains), forKey: .groups)
    }
}
