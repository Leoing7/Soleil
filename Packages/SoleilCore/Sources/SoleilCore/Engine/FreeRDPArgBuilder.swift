import Foundation

public enum ArgumentError: Error, Equatable, LocalizedError {
    case invalidProfile([ValidationIssue])
    case emptyPassword
    case emptyValue(index: Int)
    case containsNewline(index: Int)
    case forbiddenExtraArgument(String)
    case unterminatedQuote

    public var message: String {
        switch self {
        case .invalidProfile(let issues):
            return issues.map(\.message).joined(separator: "；")
        case .emptyPassword:
            return "密码不能为空"
        case .emptyValue(let index):
            return "第 \(index + 1) 个参数为空"
        case .containsNewline(let index):
            return "第 \(index + 1) 个参数含有换行，无法通过标准输入传给 FreeRDP"
        case .forbiddenExtraArgument(let arg):
            return "不允许在附加参数里使用 \(arg)（密码和参数来源由 Soleil 管理）"
        case .unterminatedQuote:
            return "引号没有闭合"
        }
    }

    public var errorDescription: String? { message }
}

/// Maps a `ConnectionProfile` to FreeRDP 3.33.1 SDL3 client arguments.
///
/// The arguments are written to the engine's stdin, one per line, after
/// `/args-from:stdin`.
public struct FreeRDPArgBuilder: Sendable {
    /// Always passed: hides the SDL-drawn "connecting" and error dialogs.
    public static let fixedArguments = ["-sdl-connection-dialog"]
    public static let redactedPassword = "********"
    /// Only argument on the engine's real command line.
    public static let argsFromStdin = "/args-from:stdin"

    /// Option names that Soleil manages itself and refuses in extra arguments.
    static let forbiddenOptionNames: Set<String> = ["p", "password", "args-from", "from-stdin"]

    private let supportsTextMode: Bool

    public init(supportsTextMode: Bool = true) {
        self.supportsTextMode = supportsTextMode
    }

    /// Full argument list including the password. Throws if anything cannot be passed safely.
    public func arguments(
        for profile: ConnectionProfile,
        password: String,
        screen: ScreenSize? = nil,
        certificateOverride: CertificatePolicy? = nil,
        tunnelPort: Int? = nil,
        supportsExperimentalUDP: Bool = false,
        directAddress: DirectAddressSelection? = nil,
        routeName: String? = nil
    ) throws -> [String] {
        guard !password.isEmpty else { throw ArgumentError.emptyPassword }
        let args = try build(profile, passwordArgument: "/p:\(password)", screen: screen,
                             certificateOverride: certificateOverride, tunnelPort: tunnelPort,
                             supportsExperimentalUDP: supportsExperimentalUDP,
                             directAddress: directAddress, routeName: routeName)
        try Self.validate(args)
        return args
    }

    /// Same arguments with the password replaced by `********`, for previews and logs.
    public func previewArguments(
        for profile: ConnectionProfile,
        screen: ScreenSize? = nil,
        certificateOverride: CertificatePolicy? = nil,
        tunnelPort: Int? = nil,
        supportsExperimentalUDP: Bool = false,
        directAddress: DirectAddressSelection? = nil,
        routeName: String? = nil
    ) throws -> [String] {
        try build(profile, passwordArgument: "/p:\(Self.redactedPassword)", screen: screen,
                  certificateOverride: certificateOverride, tunnelPort: tunnelPort,
                  supportsExperimentalUDP: supportsExperimentalUDP,
                  directAddress: directAddress, routeName: routeName)
    }

    /// The session window's title, `设备名 · 路线名` when a route was chosen, so sessions
    /// through tunnels (all `127.0.0.1:4xxxx` to the engine) can be told apart.
    public static func windowTitle(name: String, routeName: String? = nil) -> String {
        let device = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let route = routeName?.trimmingCharacters(in: .whitespacesAndNewlines), !route.isEmpty else {
            return device
        }
        return device.isEmpty ? route : device + " · " + route
    }

    /// Settings that go to the engine as environment variables instead of
    /// arguments, so engines without the Soleil patches simply ignore them.
    public func environment(for profile: ConnectionProfile) -> [String: String] {
        var environment = [
            Self.scrollDirectionVariable: profile.experience.scrollDirection.environmentValue,
            Self.pixelDensityVariable: profile.display.pixelDensity.rawValue,
            Self.keyboardModeVariable: profile.experience.keyboardMode.rawValue,
            Self.macShortcutsVariable: profile.translatesMacShortcuts
                ? profile.experience.macShortcutSide.environmentValue : "0",
            // A Mac server zooms with ⌘= and ⌘-, not Ctrl and the wheel.
            Self.pinchZoomVariable: !profile.experience.pinchZoom ? "0"
                : profile.remoteSystem == .macOS ? "keys" : "1",
        ]
        environment.merge(
            profile.experience.systemShortcuts.engineEnvironment(deviceIconID: profile.iconID, sound: profile.devices.sound)
        ) { _, shortcut in shortcut }
        let readOnly = profile.devices.activeFolders.filter(\.readOnly).map(\.name)
        if !readOnly.isEmpty {
            environment[Self.readOnlyDrivesVariable] = readOnly.joined(separator: ",")
        }
        let speed = profile.experience.scrollSpeed
        if ExperienceOptions.scrollSpeedRange.contains(speed), speed != ExperienceOptions.defaultScrollSpeed {
            environment[Self.scrollSpeedVariable] = String(speed)
        }
        if profile.display.fullscreenArea == .wholeScreen {
            environment[Self.fullscreenAreaVariable] = "screen"
        }
        if !profile.tunnel.enabled, profile.experience.networkTuning.rdpInteractiveQoS {
            environment[Self.rdpQoSVariable] = "1"
        }
        return environment
    }

    public static let scrollDirectionVariable = "SOLEIL_SCROLL_DIRECTION"
    public static let macShortcutsVariable = "SOLEIL_MAC_SHORTCUTS"
    public static let pinchZoomVariable = "SOLEIL_PINCH_ZOOM"
    public static let scrollSpeedVariable = "SOLEIL_SCROLL_SPEED"
    public static let rdpQoSVariable = "SOLEIL_RDP_INTERACTIVE_QOS"
    public static let pixelDensityVariable = "SOLEIL_PIXEL_DENSITY"
    public static let restoreWindowVariable = "SOLEIL_RESTORE_WINDOW"
    /// `screen`: desktop fullscreen covers the whole screen, beside the notch too.
    public static let fullscreenAreaVariable = "SOLEIL_FULLSCREEN_AREA"
    public static let keyboardModeVariable = "SOLEIL_KEYBOARD_MODE"
    /// Comma-separated share names the bundled engine shares read-only.
    public static let readOnlyDrivesVariable = "SOLEIL_READONLY_DRIVES"

    /// A copy-pasteable terminal command (password redacted), with `environment`
    /// as leading `NAME=value` assignments.
    public func shellCommand(executable: String, previewArguments: [String],
                             environment: [String: String] = [:]) -> String {
        let assignments = environment.sorted { $0.key < $1.key }.map { "\($0.key)=\(ShellWords.quote($0.value))" }
        return (assignments + ([executable] + previewArguments).map(ShellWords.quote)).joined(separator: " ")
    }

    /// Bytes written to the engine's stdin: one argument per line, newline-terminated.
    public static func stdinPayload(_ arguments: [String]) throws -> Data {
        try validate(arguments)
        var payload = arguments.joined(separator: "\n")
        payload.append("\n")
        return Data(payload.utf8)
    }

    /// Extra arguments split with shell quoting rules; rejects options Soleil manages.
    public static func extraArgumentList(_ text: String) throws -> [String] {
        let words: [String]
        do {
            words = try ShellWords.split(text)
        } catch {
            throw ArgumentError.unterminatedQuote
        }
        for word in words {
            if let name = optionName(of: word), forbiddenOptionNames.contains(name) {
                throw ArgumentError.forbiddenExtraArgument(word.hasPrefix("/p:") ? "/p:" : word)
            }
        }
        return words
    }

    // MARK: - Internals

    private func build(
        _ profile: ConnectionProfile,
        passwordArgument: String,
        screen: ScreenSize?,
        certificateOverride: CertificatePolicy?,
        tunnelPort: Int?,
        supportsExperimentalUDP: Bool,
        directAddress: DirectAddressSelection?,
        routeName: String?
    ) throws -> [String] {
        let issues = profile.validationIssues()
        guard issues.isEmpty else { throw ArgumentError.invalidProfile(issues) }

        // Through an SSH tunnel the engine talks to the tunnel's local end.
        let verifiedAddress = tunnelPort == nil && directAddress?.matches(profile) == true ? directAddress : nil
        let configuredHost = profile.host.trimmingCharacters(in: .whitespaces)
        let host = tunnelPort == nil ? (verifiedAddress?.numericAddress ?? configuredHost) : "127.0.0.1"
        let port = tunnelPort ?? profile.port
        var args: [String] = [
            "/v:\(ConnectionProfile.bracketedHost(host)):\(port)",
            "/u:\(profile.username.trimmingCharacters(in: .whitespaces))",
            passwordArgument,
            "/t:\(Self.windowTitle(name: profile.name, routeName: routeName))",
        ]
        if let verifiedAddress {
            // 3.33.1 uses this original host for SNI, certificate verification, and the per-port trust record.
            args.append("/server-name:\(verifiedAddress.hostName)")
        }

        if profile.reconnect.enabled {
            let range = ReconnectOptions.retryRange
            let retries = min(max(profile.reconnect.maxRetries, range.lowerBound), range.upperBound)
            args += ["+auto-reconnect", "/auto-reconnect-max-retries:\(retries)"]
        }

        // Window mode and size
        if profile.display.windowMode == .fullscreen {
            args.append("/f")
        }
        let geometry = Self.geometry(profile.display, profile.resolution, screen: screen)
        if let size = geometry.size {
            args.append("/size:\(size.width)x\(size.height)")
        }
        if let session = geometry.smartSizing {
            args.append("/smart-sizing:\(session.width)x\(session.height)")
        }

        // Codec. FreeRDP announces the 16 MB tile cache by default; the full one
        // (100 MB, what Windows clients announce) lets the server resend fewer tiles
        // when windows are scrolled, moved or switched.
        let cache = "small-cache:off"
        switch profile.display.codec {
        case .avc420: args.append("/gfx:AVC420,\(cache)")
        case .gfxAuto: args.append("/gfx:\(cache)")
        case .progressive: args.append("/gfx:progressive,\(cache)")
        case .avc444: args.append("/gfx:AVC444,AVC420,\(cache)")
        case .remoteFX: args.append("/rfx")
        }

        // FreeRDP rejects dynamic resolution together with /smart-sizing.
        let dynamic = profile.display.dynamicResolution && profile.display.pixelDensity == .retina
        args.append(dynamic ? "+dynamic-resolution" : "-dynamic-resolution")
        if let scale = profile.display.desktopScalePercent {
            args.append("/scale-desktop:\(scale)")
        }

        // Devices and folders
        let devices = profile.devices
        args.append(profile.usesSSHClipboard ? DeviceOptions.ClipboardMode.off.argument : devices.clipboardArgument)
        args.append(devices.sound.argument)
        if devices.microphone { args.append("/microphone:sys:mac") }
        if devices.camera { args.append("/dvc:rdpecam") }
        // No name: every CUPS printer, the Mac's default stays the default.
        if devices.printers { args.append("/printer") }
        if devices.smartcards { args.append("/smartcard") }
        for folder in devices.activeFolders {
            args.append("/drive:\(folder.name),\(folder.path)")
        }
        if devices.transferFolder {
            args.append("/drive:\(TransferFolder.shareName),\(TransferFolder.url(for: profile).path)")
        }

        // Experience
        switch profile.experience.network {
        case .unspecified: break
        case .auto: args.append("/network:auto")
        case .lan: args.append("/network:lan")
        }
        // FreeRDP initializes its network presets before applying explicit performance flags.
        args += profile.experience.visualEffects.arguments

        // Certificate
        switch certificateOverride ?? profile.security.certificatePolicy {
        case .tofu: args.append("/cert:tofu")
        case .prompt: break
        case .strict: args.append("/cert:deny")
        case .ignore: args.append("/cert:ignore")
        }

        if profile.experience.persistBitmapCache {
            let cachePath = BitmapCache().file(for: profile.id).path
            // The /cache options are comma-separated; the older spelling accepts a literal comma.
            let option = cachePath.contains(",") ? "/persist-cache-file:" : "/cache:persist-file:"
            args.append(option + cachePath)
        }

        args += Self.fixedArguments
        let extra = try Self.extraArgumentList(profile.extraArguments)
        if supportsTextMode, profile.experience.keyboardMode == .text, profile.experience.useUSKeyboardInTextMode,
           !extra.contains(where: { Self.optionName(of: $0) == "kbd" }) {
            args.append("/kbd:layout:0x00000409")
        }
        if supportsExperimentalUDP {
            args += extra.filter { Self.optionName(of: $0) != "multitransport" }
            let optedIn = profile.experience.experimentalUDP && !profile.tunnel.enabled && tunnelPort == nil
            args.append(optedIn ? "/multitransport:udp" : "-multitransport")
        } else {
            args += extra
        }
        return args
    }

    struct PixelSize: Equatable {
        var width: Int
        var height: Int
    }

    /// `/size` (window, in pixels) and `/smart-sizing` (session, when it differs).
    struct SessionGeometry: Equatable {
        var size: PixelSize?
        var smartSizing: PixelSize?
    }

    /// How the session and its window are sized.
    ///
    /// - Retina: the session is `/size` pixels and the SDL3 window is
    ///   `/size ÷ display scale` points, so "match screen" passes the usable
    ///   area in pixels and a fixed W×H opens at half size on Retina.
    /// - Standard (Retina screens only): the session runs at point size and
    ///   `/smart-sizing` scales it up to a window of `/size` pixels; a fixed
    ///   W×H is shown at W×H points, shrunk to fit the screen if needed.
    /// Widths are rounded down to an even number.
    static func geometry(_ display: DisplayOptions, _ resolution: ResolutionOption,
                         screen: ScreenSize?) -> SessionGeometry {
        let scaleUp = display.pixelDensity == .standard && (screen?.scale ?? 1) > 1
        switch display.windowMode {
        case .fullscreen:
            guard scaleUp, let screen else { return SessionGeometry() }
            return SessionGeometry(smartSizing: clamped(screen.fullWidth, screen.fullHeight))
        case .windowed:
            switch resolution.mode {
            case .matchScreen:
                guard let screen, screen.width >= ResolutionOption.widthRange.lowerBound,
                      screen.height >= ResolutionOption.heightRange.lowerBound else {
                    return SessionGeometry(size: clamped(resolution.width, resolution.height))
                }
                guard scaleUp else {
                    return SessionGeometry(size: pixels(screen.width, screen.height, scale: screen.scale))
                }
                // Window = session × scale exactly, so the scale-up is a clean 2×.
                let session = clamped(screen.width, screen.height)
                return SessionGeometry(size: pixels(session.width, session.height, scale: screen.scale),
                                       smartSizing: session)
            case .fixed:
                let session = clamped(resolution.width, resolution.height)
                guard scaleUp, let screen else { return SessionGeometry(size: session) }
                // Shrink to fit the usable area, keeping the aspect ratio (integer math).
                var width = session.width, height = session.height
                if width > screen.width { height = height * screen.width / width; width = screen.width }
                if height > screen.height { width = width * screen.height / height; height = screen.height }
                return SessionGeometry(size: pixels(width, height, scale: screen.scale), smartSizing: session)
            }
        }
    }

    private static func pixels(_ width: Int, _ height: Int, scale: Double) -> PixelSize {
        clamped(Int((Double(width) * scale).rounded(.down)), Int((Double(height) * scale).rounded(.down)))
    }

    private static func clamped(_ width: Int, _ height: Int) -> PixelSize {
        PixelSize(width: min(width, ResolutionOption.widthRange.upperBound) & ~1,
                  height: min(height, ResolutionOption.heightRange.upperBound))
    }

    static func validate(_ arguments: [String]) throws {
        for (index, arg) in arguments.enumerated() {
            if arg.isEmpty { throw ArgumentError.emptyValue(index: index) }
            if arg.containsLineBreak { throw ArgumentError.containsNewline(index: index) }
        }
    }

    /// `/p:secret` → `p`, `-sdl-connection-dialog` → `sdl-connection-dialog`, `foo` → nil
    static func optionName(of word: String) -> String? {
        guard let first = word.first, "/-+".contains(first) else { return nil }
        let body = word.dropFirst()
        let name = body.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? ""
        return name.lowercased()
    }
}
