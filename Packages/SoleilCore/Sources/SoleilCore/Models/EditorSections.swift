import Foundation

/// The device editor's pages, and which settings and problems belong to each. The
/// editor's sidebar dots and its fold-outs read these, so they are tested here and a new
/// setting cannot end up without a page.
public enum EditorSection: String, CaseIterable, Hashable, Sendable {
    case connection, display, input, remoteApps, devices, sshOps, securityNetwork, diagnostics

    public var title: String {
        switch self {
        case .connection: "连接"
        case .display: "显示"
        case .input: "输入"
        case .remoteApps: "远程程序"
        case .devices: "设备与文件"
        case .sshOps: "SSH 与运维"
        case .securityNetwork: "安全与网络"
        case .diagnostics: "诊断与命令"
        }
    }

    /// The page whose fields an issue is about.
    public init(issue: ValidationIssue) {
        switch issue {
        case .emptyName, .emptyHost, .invalidHost, .invalidPort, .invalidRoute, .noEnabledRoutes,
             .invalidPreferredRoute, .emptyUsername,
             .emptyWakeMAC, .invalidWakeMAC, .invalidWakeBroadcast, .invalidWakePort, .invalidWakeWait:
            self = .connection
        case .containsNewline(let field):
            self = field == "附加参数" ? .diagnostics : .connection
        case .invalidResolution, .invalidDesktopScale:
            self = .display
        case .invalidFolderName, .duplicateFolderName, .invalidFolderPath:
            self = .devices
        case .emptySSHHost, .invalidSSHPort, .invalidSSHField, .invalidSSHIdentityFile,
             .invalidRemoteProcessName, .invalidRemoteSetting:
            self = .sshOps
        case .extraArguments:
            self = .diagnostics
        }
    }

    /// One editable setting: its path in `ConnectionProfile` (stored-property names, as a
    /// `Mirror` sees them) and its page. `marksChange` is false for what every device fills in
    /// (name, address, list avatar). Dock, wake and reconnect choices mark 连接.
    public struct Field: Hashable, Sendable {
        public let path: String
        public let section: EditorSection
        public let marksChange: Bool

        init(_ path: String, _ section: EditorSection, marksChange: Bool = true) {
            self.path = path
            self.section = section
            self.marksChange = marksChange
        }
    }

    public static let fields: [Field] = [
        Field("name", .connection, marksChange: false),
        Field("host", .connection, marksChange: false),
        Field("port", .connection, marksChange: false),
        Field("username", .connection, marksChange: false),
        Field("routes", .connection, marksChange: false),
        Field("preferredRouteID", .connection, marksChange: false),
        Field("iconID", .connection, marksChange: false),
        Field("avatarColor", .connection, marksChange: false),
        Field("dockIcon", .connection),
        Field("wake.mac", .connection),
        Field("wake.broadcast", .connection),
        Field("wake.port", .connection),
        Field("wake.wakeBeforeConnect", .connection),
        Field("wake.waitSeconds", .connection),
        Field("reconnect.enabled", .connection),
        Field("reconnect.maxRetries", .connection),

        Field("resolution.mode", .display),
        Field("resolution.width", .display),
        Field("resolution.height", .display),
        Field("display.windowMode", .display),
        Field("display.fullscreenArea", .display),
        Field("display.codec", .display),
        Field("display.pixelDensity", .display),
        Field("display.dynamicResolution", .display),
        Field("display.desktopScalePercent", .display),
        Field("display.preferredScreen", .display),
        Field("experience.visualEffects", .display),
        Field("experience.persistBitmapCache", .display),
        Field("experience.quickLatencyTest", .display),

        Field("experience.keyboardMode", .input),
        Field("experience.useUSKeyboardInTextMode", .input),
        Field("experience.macShortcuts", .input),
        Field("experience.macShortcutSide", .input),
        Field("experience.pinchZoom", .input),
        Field("experience.scrollDirection", .input),
        Field("experience.scrollSpeed", .input),
        Field("experience.systemShortcuts", .input),

        Field("remoteApps", .remoteApps),

        Field("devices.clipboard", .devices),
        Field("devices.clipboardTransport", .devices),
        Field("devices.filePaste", .devices),
        Field("devices.sound", .devices),
        Field("devices.microphone", .devices),
        Field("devices.camera", .devices),
        Field("devices.printers", .devices),
        Field("devices.smartcards", .devices),
        Field("devices.shareFolders", .devices),
        Field("devices.folders", .devices),
        Field("devices.transferFolder", .devices),
        Field("sessionDropDestination", .devices),
        Field("transferPriority", .devices),
        Field("transferRateLimit", .devices),

        Field("tunnel.enabled", .sshOps),
        Field("tunnel.host", .sshOps),
        Field("tunnel.port", .sshOps),
        Field("tunnel.username", .sshOps),
        Field("tunnel.authentication", .sshOps),
        Field("tunnel.identityFile", .sshOps),
        Field("tunnel.jumpHosts", .sshOps),
        Field("diagnostics.collectRemoteLoad", .sshOps),
        Field("diagnostics.remoteProcessName", .sshOps),
        Field("remote.system", .sshOps),
        Field("remote.detectedSystem", .sshOps, marksChange: false),
        Field("remote.detectedFor", .sshOps, marksChange: false),
        Field("remote.serviceRestart", .sshOps),
        Field("remote.preventRemoteSleep", .sshOps),
        Field("remote.serviceOnSSHServer", .sshOps),

        Field("security.certificatePolicy", .securityNetwork),
        Field("security.agentAutoShare", .securityNetwork),
        Field("experience.network", .securityNetwork),
        Field("experience.networkTuning", .securityNetwork),
        Field("experience.experimentalUDP", .securityNetwork),

        Field("diagnostics.troubleshootNextConnection", .diagnostics),
        Field("extraArguments", .diagnostics),
    ]

    /// Stored properties the editor does not show, each with where it is set instead.
    public static let notInEditor: [String: String] = [
        "id": "设备标识",
        "createdAt": "添加时间",
        "lastConnectedAt": "最近连接时间",
        "modifiedAt": "修改时间",
        "qualityPreset": "会话里的画质菜单",
        "macApps": "“添加 Mac 程序”窗口",
        "wake.sshCommand": "没有界面（只在诊断包里脱敏）",
    ]

    /// The pages whose settings differ from a new device's.
    public static func changed(_ profile: ConnectionProfile, from base: ConnectionProfile = ConnectionProfile()) -> Set<Self> {
        let current = ProfileFields(profile)
        let reference = ProfileFields(base)
        var sections: Set<Self> = []
        for field in fields where field.marksChange && !sections.contains(field.section) {
            if current.value(field.path) != reference.value(field.path) { sections.insert(field.section) }
        }
        return sections
    }
}

/// A page's fold-out: a low-traffic part shown closed with a summary. A fold that holds a
/// problem opens by itself, so a red dot never points at a hidden field.
public enum EditorFold: String, CaseIterable, Hashable, Sendable {
    case wake, reconnect, remoteLoad, remoteManagement, networkTuning

    public var section: EditorSection {
        switch self {
        case .wake, .reconnect: .connection
        case .remoteLoad, .remoteManagement: .sshOps
        case .networkTuning: .securityNetwork
        }
    }

    /// The fold whose fields an issue is about, if it is in one.
    public init?(issue: ValidationIssue) {
        switch issue {
        case .emptyWakeMAC, .invalidWakeMAC, .invalidWakeBroadcast, .invalidWakePort, .invalidWakeWait:
            self = .wake
        case .invalidRemoteProcessName:
            self = .remoteLoad
        case .invalidRemoteSetting:
            self = .remoteManagement
        default:
            return nil
        }
    }
}

/// A profile's stored properties two levels deep ("tunnel.host"), read with `Mirror`.
struct ProfileFields {
    private var values: [String: AnyHashable] = [:]
    /// Every path, in declaration order; nested structs are expanded one level.
    private(set) var paths: [String] = []

    init(_ profile: ConnectionProfile) {
        for child in Mirror(reflecting: profile).children {
            guard let label = child.label else { continue }
            let inner = Mirror(reflecting: child.value)
            if inner.displayStyle == .struct, EditorSection.notInEditor[label] == nil {
                for grandchild in inner.children {
                    guard let name = grandchild.label else { continue }
                    add("\(label).\(name)", grandchild.value)
                }
            } else {
                add(label, child.value)
            }
        }
    }

    func value(_ path: String) -> AnyHashable? { values[path] }

    private mutating func add(_ path: String, _ value: Any) {
        paths.append(path)
        values[path] = value as? AnyHashable
    }
}
