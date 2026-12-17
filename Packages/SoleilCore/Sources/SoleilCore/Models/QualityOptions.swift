import Foundation

public enum QualityPreset: String, Codable, CaseIterable, Hashable, Sendable {
    case qualityFirst, balanced, performanceFirst

    public var title: String {
        switch self {
        case .qualityFirst: return "清晰优先"
        case .balanced: return "均衡"
        case .performanceFirst: return "流畅优先"
        }
    }
}

public struct VisualEffects: Codable, Hashable, Sendable {
    public enum Preset: String, Codable, CaseIterable, Hashable, Sendable {
        case followNetwork, bestQuality, balanced, lowBandwidth, custom

        public var title: String {
            switch self {
            case .followNetwork: return "跟随网络类型"
            case .bestQuality: return "最佳画质"
            case .balanced: return "均衡"
            case .lowBandwidth: return "最省流量"
            case .custom: return "自定义"
            }
        }
    }

    public var preset: Preset
    public var fontSmoothing: Bool
    public var windowDrag: Bool
    public var menuAnimations: Bool
    public var themes: Bool
    public var wallpaper: Bool
    public var desktopComposition: Bool

    var arguments: [String] {
        guard preset != .followNetwork else { return [] }
        let values: [Bool]
        switch preset {
        case .followNetwork: return []
        case .bestQuality: values = Array(repeating: true, count: 6)
        case .balanced: values = [true, false, false, true, false, false]
        case .lowBandwidth: values = Array(repeating: false, count: 6)
        case .custom: values = [fontSmoothing, windowDrag, menuAnimations, themes, wallpaper, desktopComposition]
        }
        let names = ["fonts", "window-drag", "menu-anims", "themes", "wallpaper", "aero"]
        return zip(names, values).map { ($1 ? "+" : "-") + $0 }
    }

    public init(preset: Preset = .followNetwork, fontSmoothing: Bool = true, windowDrag: Bool = false,
                menuAnimations: Bool = false, themes: Bool = true, wallpaper: Bool = false,
                desktopComposition: Bool = false) {
        self.preset = preset
        self.fontSmoothing = fontSmoothing
        self.windowDrag = windowDrag
        self.menuAnimations = menuAnimations
        self.themes = themes
        self.wallpaper = wallpaper
        self.desktopComposition = desktopComposition
    }

    enum CodingKeys: String, CodingKey {
        case preset, fontSmoothing, windowDrag, menuAnimations, themes, wallpaper, desktopComposition
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(preset: (try? values.decodeIfPresent(Preset.self, forKey: .preset)) ?? .followNetwork,
                  fontSmoothing: try values.decodeIfPresent(Bool.self, forKey: .fontSmoothing) ?? true,
                  windowDrag: try values.decodeIfPresent(Bool.self, forKey: .windowDrag) ?? false,
                  menuAnimations: try values.decodeIfPresent(Bool.self, forKey: .menuAnimations) ?? false,
                  themes: try values.decodeIfPresent(Bool.self, forKey: .themes) ?? true,
                  wallpaper: try values.decodeIfPresent(Bool.self, forKey: .wallpaper) ?? false,
                  desktopComposition: try values.decodeIfPresent(Bool.self, forKey: .desktopComposition) ?? false)
    }
}

/// Overrides a device's picture and experience settings for just one network route.
public struct RouteQualityOverrides: Codable, Hashable, Sendable {
    public var codec: DisplayOptions.Codec?
    public var network: ExperienceOptions.NetworkType?
    public var pixelDensity: DisplayOptions.PixelDensity?
    public var dynamicResolution: Bool?
    public var resolution: ResolutionOption?
    public var windowMode: DisplayOptions.WindowMode?
    public var visualEffects: VisualEffects?
    public var sound: DeviceOptions.SoundPlayback?
    public var camera: Bool?

    public init(codec: DisplayOptions.Codec? = nil, network: ExperienceOptions.NetworkType? = nil) {
        self.codec = codec
        self.network = network
    }

    public func apply(to profile: inout ConnectionProfile) {
        profile.display.codec = codec ?? profile.display.codec
        profile.experience.network = network ?? profile.experience.network
        profile.display.pixelDensity = pixelDensity ?? profile.display.pixelDensity
        profile.display.dynamicResolution = dynamicResolution ?? profile.display.dynamicResolution
        profile.resolution = resolution ?? profile.resolution
        profile.display.windowMode = windowMode ?? profile.display.windowMode
        profile.experience.visualEffects = visualEffects ?? profile.experience.visualEffects
        profile.devices.sound = sound ?? profile.devices.sound
        profile.devices.camera = camera ?? profile.devices.camera
    }
}
