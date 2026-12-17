import Foundation

/// Only the selection travels in backups and iCloud. Custom artwork is local to this Mac.
/// `automatic` draws the device's initial (`SessionDockMonogram`) in its badge colour.
/// A selection this version does not know (the retired built-in emblems) decodes as `automatic`.
public enum SessionDockIcon: Hashable, Sendable, Codable {
    case automatic
    case custom(String)

    public static func custom(for id: UUID) -> Self { .custom(id.uuidString + ".png") }
}

/// The character the automatic Dock icon shows: the first letter, digit or CJK character of the
/// device's name (else of its address), upper-cased when it has a single-character capital.
public enum SessionDockMonogram {
    public static func glyph(for profile: ConnectionProfile) -> String {
        glyph(name: profile.name, host: profile.host)
    }

    public static func glyph(name: String, host: String) -> String {
        for source in [name, host] {
            for character in source {
                guard let scalar = character.unicodeScalars.first,
                      scalar.properties.isAlphabetic || scalar.properties.numericType != nil else { continue }
                // A keycap or emoji sequence keeps only its base character.
                let emoji = character.unicodeScalars.contains {
                    $0.value == 0xFE0F || $0.value == 0x20E3 || $0.properties.isEmojiPresentation
                }
                let text = emoji ? String(scalar) : String(character)
                let upper = text.uppercased()
                return upper.count == 1 ? upper : text
            }
        }
        return "?"
    }
}

/// One saved remote device. Never contains a password.
public struct ConnectionProfile: Identifiable, Hashable, Sendable {
    public static let defaultPort = 3389

    public var id: UUID
    /// Display name, also used as the remote window title (`/t:`).
    public var name: String
    public var host: String
    public var port: Int
    public var username: String
    public var resolution: ResolutionOption
    public var display: DisplayOptions
    public var experience: ExperienceOptions
    public var devices: DeviceOptions
    /// When enabled, `host` and `port` are the RDP server as seen from the SSH server.
    public var tunnel: SSHTunnelOptions
    public var security: SecurityOptions
    public var reconnect: ReconnectOptions
    public var wake: WakeOptions
    public var diagnostics: DiagnosticsOptions
    /// Host info, power, rescue and keep-awake settings for the SSH server.
    public var remote: RemoteManagementOptions
    public var sessionDropDestination: SessionDropDestination
    public var routes: [Route]
    public var preferredRouteID: UUID?
    public var qualityPreset: QualityPreset
    /// Extra FreeRDP arguments, split with shell-like quoting rules.
    public var extraArguments: String
    /// Identifier from the app's device icon catalog.
    public var iconID: String
    /// The badge colour chosen in the editor; nil picks one by the device's kind.
    public var avatarColor: AvatarColor?
    public var dockIcon: SessionDockIcon = .automatic
    public var createdAt: Date
    public var lastConnectedAt: Date?
    /// Whether file transfers slow down while a session to this device is open.
    public var transferPriority: TransferPriority
    /// The cap for `TransferPriority.fixed`, in bytes per second (at least 16 KB/s).
    public var transferRateLimit: Int
    /// Windows programs to open as their own windows.
    public var remoteApps: [RemoteApp]
    /// When the settings last changed, for merging backups and iCloud copies.
    public var modifiedAt: Date?
    /// Mac programs to open as their own windows (crop mode).
    public var macApps: [MacApp]

    public init(
        id: UUID = UUID(),
        name: String = "",
        host: String = "",
        port: Int = ConnectionProfile.defaultPort,
        username: String = "",
        resolution: ResolutionOption = .default,
        display: DisplayOptions = DisplayOptions(),
        experience: ExperienceOptions = ExperienceOptions(),
        devices: DeviceOptions = DeviceOptions(),
        tunnel: SSHTunnelOptions = SSHTunnelOptions(),
        security: SecurityOptions = SecurityOptions(),
        reconnect: ReconnectOptions = ReconnectOptions(),
        wake: WakeOptions = WakeOptions(),
        diagnostics: DiagnosticsOptions = DiagnosticsOptions(),
        remote: RemoteManagementOptions = RemoteManagementOptions(),
        sessionDropDestination: SessionDropDestination = .desktop,
        routes: [Route] = [],
        preferredRouteID: UUID? = nil,
        qualityPreset: QualityPreset = .balanced,
        extraArguments: String = "",
        iconID: String = "desktop",
        avatarColor: AvatarColor? = nil,
        dockIcon: SessionDockIcon = .automatic,
        createdAt: Date = Date(),
        lastConnectedAt: Date? = nil,
        transferPriority: TransferPriority = .session,
        transferRateLimit: Int = TransferPriority.defaultRate,
        remoteApps: [RemoteApp] = [],
        modifiedAt: Date? = nil,
        macApps: [MacApp] = []
    ) {
        self.id = id
        self.name = name
        self.host = host
        self.port = port
        self.username = username
        self.resolution = resolution
        self.display = display
        self.experience = experience
        self.devices = devices
        self.tunnel = tunnel
        self.security = security
        self.reconnect = reconnect
        self.wake = wake
        self.diagnostics = diagnostics
        self.remote = remote
        self.sessionDropDestination = sessionDropDestination
        self.routes = routes
        self.preferredRouteID = preferredRouteID
        self.qualityPreset = qualityPreset
        self.extraArguments = extraArguments
        self.iconID = iconID
        self.avatarColor = avatarColor
        self.dockIcon = dockIcon
        self.createdAt = createdAt
        self.lastConnectedAt = lastConnectedAt
        self.transferPriority = transferPriority
        self.transferRateLimit = transferRateLimit
        self.remoteApps = remoteApps
        self.modifiedAt = modifiedAt
        self.macApps = macApps
    }

    /// `host:port`, with IPv6 literals in brackets.
    public var endpoint: String {
        "\(Self.bracketedHost(host.trimmingCharacters(in: .whitespaces))):\(port)"
    }

    /// The endpoint, prefixed with the SSH server when connecting through a tunnel:
    /// `maple@192.168.50.198 → localhost:3389`.
    public var routeDescription: String {
        tunnel.enabled ? "\(tunnel.summary) → \(endpoint)" : endpoint
    }

    public var effectiveRoutes: [Route] {
        guard routes.isEmpty else { return routes }
        let mode: Route.Mode = tunnel.enabled ? .sshTunnel : .direct
        return [Route(id: id, name: mode.title, mode: mode, host: host, port: port, qualityPreset: qualityPreset)]
    }

    static func bracketedHost(_ host: String) -> String {
        if host.contains(":") && !host.hasPrefix("[") {
            return "[\(host)]"
        }
        return host
    }

    /// A copy suitable for "复制配置": new identity, no history.
    public func duplicated(nameSuffix: String = " 副本") -> ConnectionProfile {
        var copy = self
        copy.id = UUID()
        if case .custom = dockIcon { copy.dockIcon = .custom(for: copy.id) }
        copy.name = name + nameSuffix
        copy.createdAt = Date()
        copy.lastConnectedAt = nil
        return copy
    }
}

// MARK: - Codable with defaults (older files may miss newer keys)

extension ConnectionProfile: Codable {
    enum CodingKeys: String, CodingKey {
        case id, name, host, port, username, resolution, display, experience, devices, tunnel, security
        case reconnect, wake, diagnostics, remote, sessionDropDestination, routes, preferredRouteID, qualityPreset
        case extraArguments, iconID, avatarColor, dockIcon, createdAt, lastConnectedAt
        case transferPriority, transferRateLimit, remoteApps, modifiedAt, macApps
    }

    /// `experience.clipboard` / `experience.audio` from files written before `devices`.
    enum LegacyExperienceKeys: String, CodingKey { case clipboard, audio }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(UUID.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        host = try c.decodeIfPresent(String.self, forKey: .host) ?? ""
        port = try c.decodeIfPresent(Int.self, forKey: .port) ?? Self.defaultPort
        username = try c.decodeIfPresent(String.self, forKey: .username) ?? ""
        resolution = try c.decodeIfPresent(ResolutionOption.self, forKey: .resolution) ?? .default
        display = try c.decodeIfPresent(DisplayOptions.self, forKey: .display) ?? DisplayOptions()
        experience = try c.decodeIfPresent(ExperienceOptions.self, forKey: .experience) ?? ExperienceOptions()
        if let devices = try c.decodeIfPresent(DeviceOptions.self, forKey: .devices) {
            self.devices = devices
        } else {
            var devices = DeviceOptions()
            if let legacy = try? c.nestedContainer(keyedBy: LegacyExperienceKeys.self, forKey: .experience) {
                if let clipboard = try? legacy.decodeIfPresent(Bool.self, forKey: .clipboard) {
                    devices.clipboard = clipboard ? .bidirectional : .off
                }
                if let audio = try? legacy.decodeIfPresent(Bool.self, forKey: .audio) {
                    devices.sound = audio ? .local : .off
                }
            }
            self.devices = devices
        }
        tunnel = try c.decodeIfPresent(SSHTunnelOptions.self, forKey: .tunnel) ?? SSHTunnelOptions()
        security = try c.decodeIfPresent(SecurityOptions.self, forKey: .security) ?? SecurityOptions()
        reconnect = try c.decodeIfPresent(ReconnectOptions.self, forKey: .reconnect) ?? ReconnectOptions()
        wake = try c.decodeIfPresent(WakeOptions.self, forKey: .wake) ?? WakeOptions()
        diagnostics = try c.decodeIfPresent(DiagnosticsOptions.self, forKey: .diagnostics) ?? DiagnosticsOptions()
        remote = try c.decodeIfPresent(RemoteManagementOptions.self, forKey: .remote) ?? RemoteManagementOptions()
        sessionDropDestination = (try? c.decodeIfPresent(SessionDropDestination.self, forKey: .sessionDropDestination))
            ?? .desktop
        routes = try c.decodeIfPresent([Route].self, forKey: .routes) ?? []
        preferredRouteID = try c.decodeIfPresent(UUID.self, forKey: .preferredRouteID)
        qualityPreset = (try? c.decodeIfPresent(QualityPreset.self, forKey: .qualityPreset)) ?? .balanced
        extraArguments = try c.decodeIfPresent(String.self, forKey: .extraArguments) ?? ""
        iconID = try c.decodeIfPresent(String.self, forKey: .iconID) ?? "desktop"
        avatarColor = (try? c.decodeIfPresent(AvatarColor.self, forKey: .avatarColor)) ?? nil
        dockIcon = (try? c.decodeIfPresent(SessionDockIcon.self, forKey: .dockIcon)) ?? .automatic
        if case .custom(let file) = dockIcon,
           file.utf8.count > 255 || !file.hasSuffix(".png")
            || file.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "/:\\"))) != nil {
            dockIcon = .automatic
        }
        createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt) ?? Date()
        lastConnectedAt = try c.decodeIfPresent(Date.self, forKey: .lastConnectedAt)
        transferPriority = (try? c.decodeIfPresent(TransferPriority.self, forKey: .transferPriority)) ?? .session
        transferRateLimit = (try? c.decodeIfPresent(Int.self, forKey: .transferRateLimit))
            .map { max(Int(TransferThrottle.minimumRate), $0) } ?? TransferPriority.defaultRate
        remoteApps = (try? c.decodeIfPresent([RemoteApp].self, forKey: .remoteApps)) ?? []
        modifiedAt = try? c.decodeIfPresent(Date.self, forKey: .modifiedAt)
        macApps = (try? c.decodeIfPresent([MacApp].self, forKey: .macApps)) ?? []
    }
}

// MARK: - Resolution

public struct ResolutionOption: Codable, Hashable, Sendable {
    public enum Mode: String, Codable, CaseIterable, Sendable {
        /// Use `width` × `height`.
        case fixed
        /// Size the session to the current screen when connecting.
        case matchScreen
    }

    public var mode: Mode
    public var width: Int
    public var height: Int

    public init(mode: Mode, width: Int, height: Int) {
        self.mode = mode
        self.width = width
        self.height = height
    }

    public static let `default` = ResolutionOption(mode: .matchScreen, width: 1920, height: 1080)
    public static let widthRange = 640...8192
    public static let heightRange = 480...8192

    public static let presets: [ResolutionPreset] = [
        ResolutionPreset(width: 1920, height: 1080),
        ResolutionPreset(width: 2560, height: 1440),
        ResolutionPreset(width: 2560, height: 1600),
        ResolutionPreset(width: 3024, height: 1964),
    ]

    public static func fixed(_ width: Int, _ height: Int) -> ResolutionOption {
        ResolutionOption(mode: .fixed, width: width, height: height)
    }

    public var isValid: Bool {
        mode == .matchScreen || (Self.widthRange.contains(width) && Self.heightRange.contains(height))
    }

    public var summary: String {
        switch mode {
        case .matchScreen: return "跟随屏幕"
        case .fixed: return "\(width)×\(height)"
        }
    }
}

public struct ResolutionPreset: Hashable, Sendable, Identifiable {
    public var width: Int
    public var height: Int
    public var id: String { "\(width)x\(height)" }
    public var title: String { "\(width)×\(height)" }

    public init(width: Int, height: Int) {
        self.width = width
        self.height = height
    }
}

/// The main screen as the app sees it when connecting.
///
/// `width` × `height` is the area a session window's content can fill and
/// `fullWidth` × `fullHeight` the whole screen, both in points; `scale` is the
/// backing scale factor (2 on Retina). The SDL3 client treats `/size` as
/// pixels and divides it by the display scale to size its window, so the
/// argument builder converts points to pixels with `scale`.
public struct ScreenSize: Hashable, Sendable {
    public var width: Int
    public var height: Int
    public var scale: Double
    public var fullWidth: Int
    public var fullHeight: Int

    public init(width: Int, height: Int, scale: Double = 1, fullWidth: Int? = nil, fullHeight: Int? = nil) {
        self.width = width
        self.height = height
        self.scale = max(scale, 1)
        self.fullWidth = fullWidth ?? width
        self.fullHeight = fullHeight ?? height
    }
}

// MARK: - Display

public struct DisplayOptions: Codable, Hashable, Sendable {
    public enum WindowMode: String, Codable, CaseIterable, Sendable {
        case windowed, fullscreen

        public var title: String {
            switch self {
            case .windowed: return "窗口"
            case .fullscreen: return "全屏"
            }
        }
    }

    public enum Codec: String, Codable, CaseIterable, Sendable {
        case avc444, avc420, gfxAuto, progressive, remoteFX

        public var title: String {
            switch self {
            case .avc420: return "AVC420（H.264）"
            case .gfxAuto: return "EGFX 自动"
            case .progressive: return "Progressive"
            case .avc444: return "AVC444（H.264，推荐）"
            case .remoteFX: return "RemoteFX（旧版）"
            }
        }

        public var note: String? {
            switch self {
            case .avc444: return "服务端不支持时回退到其他编码"
            case .remoteFX: return "用于旧版服务端"
            default: return nil
            }
        }
    }

    /// How the session maps onto a Retina screen.
    public enum PixelDensity: String, Codable, CaseIterable, Sendable {
        /// Session at device pixels: sharpest. The server must honor the desktop
        /// scale factor (Windows does), or its UI looks half size.
        case retina
        /// Session at point size, scaled up by the client (`/smart-sizing`):
        /// normal-size UI on any server, slightly soft. Excludes dynamic resolution.
        case standard

        public var title: String {
            switch self {
            case .retina: return "Retina 高清"
            case .standard: return "标准尺寸"
            }
        }

        public var note: String {
            switch self {
            case .retina:
                return "按屏幕像素运行，需要服务器支持桌面缩放"
            case .standard:
                return "按点数运行后放大到窗口，不能使用动态分辨率"
            }
        }
    }

    /// How much of a notched built-in screen a fullscreen desktop session takes.
    public enum FullscreenArea: String, Codable, CaseIterable, Sendable {
        /// macOS fullscreen in its own Space, below the notch.
        case belowNotch
        /// A borderless window over the whole screen, beside the notch too. It stays in the
        /// current Space; the menu bar and Dock show when the pointer reaches them.
        case wholeScreen

        public var title: String {
            switch self {
            case .belowNotch: return "避开刘海"
            case .wholeScreen: return "铺满整屏"
            }
        }
    }

    public var windowMode: WindowMode
    public var fullscreenArea: FullscreenArea
    public var codec: Codec
    public var pixelDensity: PixelDensity
    /// Ignored (sent as off) in `.standard`, which FreeRDP cannot combine with it.
    public var dynamicResolution: Bool
    /// `nil` means automatic (SDL3 follows the display scale).
    public var desktopScalePercent: Int?
    /// The screen a desktop session opens on; nil is the screen in use. A screen that is not
    /// connected falls back to the screen in use and stays chosen.
    public var preferredScreen: PreferredScreen?

    /// A screen of this Mac, found again by a key from its vendor, model and serial number.
    public struct PreferredScreen: Codable, Hashable, Sendable {
        public var id: String
        /// The name it had when chosen, for when it is not connected.
        public var name: String

        public init(id: String, name: String) {
            self.id = id
            self.name = name
        }
    }

    public static let desktopScaleChoices = [100, 125, 150, 200]
    public static let desktopScaleRange = 100...500

    public init(
        windowMode: WindowMode = .windowed,
        fullscreenArea: FullscreenArea = .belowNotch,
        codec: Codec = .avc444,
        pixelDensity: PixelDensity = .retina,
        dynamicResolution: Bool = true,
        desktopScalePercent: Int? = nil,
        preferredScreen: PreferredScreen? = nil
    ) {
        self.windowMode = windowMode
        self.fullscreenArea = fullscreenArea
        self.codec = codec
        self.pixelDensity = pixelDensity
        self.dynamicResolution = dynamicResolution
        self.desktopScalePercent = desktopScalePercent
        self.preferredScreen = preferredScreen
    }

    enum CodingKeys: String, CodingKey {
        case windowMode, fullscreenArea, codec, pixelDensity, dynamicResolution, desktopScalePercent, preferredScreen
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let defaults = DisplayOptions()
        windowMode = (try? c.decodeIfPresent(WindowMode.self, forKey: .windowMode)) ?? defaults.windowMode
        fullscreenArea = (try? c.decodeIfPresent(FullscreenArea.self, forKey: .fullscreenArea)) ?? defaults.fullscreenArea
        codec = (try? c.decodeIfPresent(Codec.self, forKey: .codec)) ?? defaults.codec
        pixelDensity = (try? c.decodeIfPresent(PixelDensity.self, forKey: .pixelDensity)) ?? defaults.pixelDensity
        dynamicResolution = try c.decodeIfPresent(Bool.self, forKey: .dynamicResolution) ?? defaults.dynamicResolution
        desktopScalePercent = try c.decodeIfPresent(Int.self, forKey: .desktopScalePercent)
        preferredScreen = try? c.decodeIfPresent(PreferredScreen.self, forKey: .preferredScreen)
    }
}

// MARK: - Experience

public struct ExperienceOptions: Codable, Hashable, Sendable {
    public enum NetworkType: String, Codable, CaseIterable, Sendable {
        case unspecified, auto, lan

        public var title: String {
            switch self {
            case .unspecified: return "不指定"
            case .auto: return "自动"
            case .lan: return "局域网"
            }
        }
    }

    /// Wheel and trackpad scrolling in the session. Only differs while macOS
    /// "natural scrolling" is on, which the SDL client reports as a flipped wheel.
    public enum ScrollDirection: String, Codable, CaseIterable, Sendable {
        /// Scroll the same way as everywhere else on this Mac.
        case followMac
        /// Undo natural scrolling, like a traditional wheel (FreeRDP's default).
        case reversed

        public var title: String {
            switch self {
            case .followMac: return "与 Mac 相同"
            case .reversed: return "反转"
            }
        }

        public var note: String {
            switch self {
            case .followMac:
                return "与本机滚动方向一致"
            case .reversed:
                return "与本机滚动方向相反"
            }
        }

        /// `SOLEIL_SCROLL_DIRECTION` for the bundled engine; other engines ignore it.
        var environmentValue: String {
            switch self {
            case .followMac: return "local"
            case .reversed: return "flip"
            }
        }
    }

    public var network: NetworkType
    public var scrollDirection: ScrollDirection
    public var visualEffects: VisualEffects
    public var persistBitmapCache: Bool
    public var quickLatencyTest: Bool
    public var keyboardMode: KeyboardMode
    public var useUSKeyboardInTextMode: Bool
    public var systemShortcuts: SystemShortcutOptions
    public var scrollSpeed: Double
    public var networkTuning: NetworkTuningOptions
    public var experimentalUDP: Bool
    /// ⌘C/⌘V/⌘X/⌘A/⌘Z/⌘F reach Windows as Ctrl shortcuts and ⌘⇧Z as Ctrl+Y; other ⌘ keys stay Win.
    public var macShortcuts: Bool
    /// Which ⌘ key translates when `macShortcuts` is on; the other stays a Win key. Separate
    /// from the switch so devices saved before it read the same on older versions.
    public var macShortcutSide: MacShortcutSide
    /// A trackpad pinch zooms the remote application (Ctrl + wheel while it lasts).
    public var pinchZoom: Bool

    public enum MacShortcutSide: String, Codable, CaseIterable, Sendable {
        case both, left, right

        /// `SOLEIL_MAC_SHORTCUTS` while translating.
        public var environmentValue: String {
            switch self {
            case .both: return "1"
            case .left: return "left"
            case .right: return "right"
            }
        }
    }

    /// The editor's single picker: off, or which ⌘ translates.
    public enum MacShortcutChoice: String, CaseIterable, Sendable {
        case off, left, right, both

        public var title: String {
            switch self {
            case .off: return "关闭"
            case .left: return "左侧 ⌘"
            case .right: return "右侧 ⌘"
            case .both: return "两侧 ⌘"
            }
        }
    }

    public var macShortcutChoice: MacShortcutChoice {
        get {
            guard macShortcuts else { return .off }
            switch macShortcutSide {
            case .both: return .both
            case .left: return .left
            case .right: return .right
            }
        }
        set {
            macShortcuts = newValue != .off
            switch newValue {
            case .off: break
            case .left: macShortcutSide = .left
            case .right: macShortcutSide = .right
            case .both: macShortcutSide = .both
            }
        }
    }

    public static let scrollSpeedRange = 0.5...3.0
    public static let defaultScrollSpeed = 1.0

    public init(network: NetworkType = .unspecified, scrollDirection: ScrollDirection = .followMac,
                visualEffects: VisualEffects = VisualEffects(), persistBitmapCache: Bool = false,
                quickLatencyTest: Bool = false, keyboardMode: KeyboardMode = .scancode,
                useUSKeyboardInTextMode: Bool = false,
                systemShortcuts: SystemShortcutOptions = SystemShortcutOptions(),
                scrollSpeed: Double = Self.defaultScrollSpeed,
                networkTuning: NetworkTuningOptions = NetworkTuningOptions(),
                experimentalUDP: Bool = false, macShortcuts: Bool = true,
                macShortcutSide: MacShortcutSide = .both, pinchZoom: Bool = true) {
        self.network = network
        self.scrollDirection = scrollDirection
        self.visualEffects = visualEffects
        self.persistBitmapCache = persistBitmapCache
        self.quickLatencyTest = quickLatencyTest
        self.keyboardMode = keyboardMode
        self.useUSKeyboardInTextMode = useUSKeyboardInTextMode
        self.systemShortcuts = systemShortcuts
        self.scrollSpeed = scrollSpeed
        self.networkTuning = networkTuning
        self.experimentalUDP = experimentalUDP
        self.macShortcuts = macShortcuts
        self.macShortcutSide = macShortcutSide
        self.pinchZoom = pinchZoom
    }

    /// Clipboard and sound moved to `DeviceOptions`; `ConnectionProfile` reads old files.
    enum CodingKeys: String, CodingKey {
        case network, scrollDirection, visualEffects, persistBitmapCache, quickLatencyTest
        case keyboardMode, useUSKeyboardInTextMode, systemShortcuts, scrollSpeed, networkTuning, experimentalUDP
        case macShortcuts, macShortcutSide, pinchZoom
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let defaults = ExperienceOptions()
        network = (try? c.decodeIfPresent(NetworkType.self, forKey: .network)) ?? defaults.network
        scrollDirection = (try? c.decodeIfPresent(ScrollDirection.self, forKey: .scrollDirection))
            ?? defaults.scrollDirection
        visualEffects = try c.decodeIfPresent(VisualEffects.self, forKey: .visualEffects) ?? defaults.visualEffects
        persistBitmapCache = try c.decodeIfPresent(Bool.self, forKey: .persistBitmapCache) ?? defaults.persistBitmapCache
        quickLatencyTest = try c.decodeIfPresent(Bool.self, forKey: .quickLatencyTest) ?? defaults.quickLatencyTest
        keyboardMode = (try? c.decodeIfPresent(KeyboardMode.self, forKey: .keyboardMode)) ?? defaults.keyboardMode
        useUSKeyboardInTextMode = try c.decodeIfPresent(Bool.self, forKey: .useUSKeyboardInTextMode)
            ?? defaults.useUSKeyboardInTextMode
        systemShortcuts = try c.decodeIfPresent(SystemShortcutOptions.self, forKey: .systemShortcuts) ?? defaults.systemShortcuts
        let rawScrollSpeed = try c.decodeIfPresent(Double.self, forKey: .scrollSpeed)
        scrollSpeed = rawScrollSpeed.flatMap { Self.scrollSpeedRange.contains($0) ? $0 : nil } ?? defaults.scrollSpeed
        networkTuning = try c.decodeIfPresent(NetworkTuningOptions.self, forKey: .networkTuning) ?? defaults.networkTuning
        experimentalUDP = try c.decodeIfPresent(Bool.self, forKey: .experimentalUDP) ?? defaults.experimentalUDP
        macShortcuts = try c.decodeIfPresent(Bool.self, forKey: .macShortcuts) ?? defaults.macShortcuts
        macShortcutSide = (try? c.decodeIfPresent(MacShortcutSide.self, forKey: .macShortcutSide))
            ?? defaults.macShortcutSide
        pinchZoom = try c.decodeIfPresent(Bool.self, forKey: .pinchZoom) ?? defaults.pinchZoom
    }
}

// MARK: - Security

public enum CertificatePolicy: String, Codable, CaseIterable, Sendable {
    /// Accept on first connect, deny later mismatches without prompting.
    case tofu
    /// No `/cert` option: the SDL client asks for unknown or changed certificates.
    case prompt
    /// `/cert:deny`: only previously trusted certificates, no interaction.
    case strict
    /// `/cert:ignore`: skip all checks (LAN debugging only).
    case ignore

    public var title: String {
        switch self {
        case .tofu: return "首次信任（TOFU）"
        case .prompt: return "每次询问"
        case .strict: return "严格"
        case .ignore: return "忽略（仅内网调试）"
        }
    }

    public var note: String {
        switch self {
        case .tofu: return "首次连接接受证书，之后证书变化时拒绝"
        case .prompt: return "证书未知或变化时确认"
        case .strict: return "只接受已信任的证书"
        case .ignore: return "不校验证书，有中间人攻击风险"
        }
    }
}

public struct SecurityOptions: Codable, Hashable, Sendable {
    public var certificatePolicy: CertificatePolicy
    /// Share each new desktop session of this device with Agents (MCP) as it connects.
    public var agentAutoShare: AgentAutoShare

    public init(certificatePolicy: CertificatePolicy = .tofu, agentAutoShare: AgentAutoShare = .off) {
        self.certificatePolicy = certificatePolicy
        self.agentAutoShare = agentAutoShare
    }

    enum CodingKeys: String, CodingKey { case certificatePolicy, agentAutoShare }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        certificatePolicy = (try? c.decodeIfPresent(CertificatePolicy.self, forKey: .certificatePolicy)) ?? .tofu
        agentAutoShare = (try? c.decodeIfPresent(AgentAutoShare.self, forKey: .agentAutoShare)) ?? .off
    }
}

/// What a device's sessions show Agents without the user sharing each one by hand.
public enum AgentAutoShare: String, Codable, CaseIterable, Sendable {
    case off, view, control

    public var title: String {
        switch self {
        case .off: "不自动分享"
        case .view: "分享画面"
        case .control: "分享并允许操作"
        }
    }
}
