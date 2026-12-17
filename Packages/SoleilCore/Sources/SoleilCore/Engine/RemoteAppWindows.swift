import CryptoKit
import Foundation

public struct RemoteAppWindow: Equatable, Sendable {
    public let id: UInt32
    public let owner: UInt32?
    public let appID: String
    public let imageName: String
    public let title: String
    public let visible: Bool
    /// The engine resumed the session's start program in this existing window.
    public let reusedStartWindow: Bool

    public init(id: UInt32, owner: UInt32?, appID: String, imageName: String, title: String, visible: Bool,
                reusedStartWindow: Bool = false) {
        self.id = id
        self.owner = owner
        self.appID = appID
        self.imageName = imageName
        self.title = title
        self.visible = visible
        self.reusedStartWindow = reusedStartWindow
    }
}

public struct RemoteAppWindowIcon: Equatable, Sendable {
    public let width: Int
    public let height: Int
    public let bgra: Data

    init?(width: Int, height: Int, hex: String) {
        guard (1...64).contains(width), (1...64).contains(height),
              hex.utf8.count == width * height * 8 else { return nil }
        var bytes = Data(capacity: width * height * 4)
        var digit: UInt8?
        for scalar in hex.utf8 {
            let value: UInt8
            switch scalar {
            case 48...57: value = scalar - 48
            case 97...102: value = scalar - 87
            default: return nil
            }
            if let first = digit {
                bytes.append(first * 16 + value)
                digit = nil
            } else {
                digit = value
            }
        }
        self.width = width
        self.height = height
        self.bgra = bytes
    }
}

public struct RemoteAppWindowGroup: Equatable, Sendable {
    public let key: String
    public let name: String
    public let programID: UUID?
    public let windows: [RemoteAppWindow]

    public func bundleIdentifier(for profileID: UUID) -> String {
        "io.github.leoing7.soleil.remoteapp." + SHA256.hash(data: Data("\(profileID.uuidString):\(key)".utf8))
            .prefix(8).map { String(format: "%02x", $0) }.joined()
    }
}

public struct RemoteAppWindows: Sendable {
    private var windows: [UInt32: RemoteAppWindow] = [:]
    private var icons: [UInt32: RemoteAppWindowIcon] = [:]

    public init() {}

    public mutating func update(_ window: RemoteAppWindow) {
        guard windows[window.id] != nil || windows.count < 128 else { return }
        windows[window.id] = window
    }

    public mutating func remove(_ id: UInt32) {
        windows[id] = nil
        icons[id] = nil
    }

    public mutating func updateIcon(_ id: UInt32, _ icon: RemoteAppWindowIcon) {
        guard windows[id] != nil else { return }
        icons[id] = icon
    }

    public func icon(for group: RemoteAppWindowGroup) -> RemoteAppWindowIcon? {
        group.windows.compactMap { icons[$0.id] }.max { $0.width * $0.height < $1.width * $1.height }
    }

    /// Top-level windows that are on screen; a launch compares them before and after.
    public var visibleRootIDs: Set<UInt32> {
        Set(windows.values.filter { $0.visible && $0.owner == nil }.map(\.id))
    }

    public var coverage: (appID: Int, image: Int, total: Int) {
        let visible = windows.values.filter { $0.visible && $0.owner == nil }
        return (visible.count(where: { !$0.appID.isEmpty }),
                visible.count(where: { !$0.imageName.isEmpty }), visible.count)
    }

    public func activationWindow(for program: RemoteApp) -> RemoteAppWindow? {
        // A same-program placeholder can be visible and have a lower ID than the reused window.
        let reused = windows.values.lazy
            .filter { $0.reusedStartWindow && Self.matches(program, window: $0) }
            .min { $0.id < $1.id }
        if let reused { return reused }

        let matches = windows.values.filter { window in
            guard window.visible, let identity = root(for: window) else { return false }
            return Self.matches(program, window: identity)
        }
        return matches.min { first, second in
            if (first.owner == nil) != (second.owner == nil) { return first.owner == nil }
            return first.id < second.id
        }
    }

    public func groups(deviceName: String, programs: [RemoteApp]) -> [RemoteAppWindowGroup] {
        let groups = Dictionary(grouping: windows.values.filter(\.visible)) { key(for: $0) }
        return groups.map { key, members in
            let members = members.sorted { $0.id < $1.id }
            let identity = members.lazy.compactMap { root(for: $0) }.first
            let program = programs.first { app in
                guard let identity else { return false }
                return Self.matches(app, window: identity)
            }
            let reportedName = identity.map { Self.filename($0.appID.isEmpty ? $0.imageName : $0.appID) }
            let name = key == "device" ? deviceName : program?.displayName ?? reportedName ?? deviceName
            return RemoteAppWindowGroup(key: key, name: name, programID: program?.id, windows: members)
        }.sorted { $0.key < $1.key }
    }

    private func root(for window: RemoteAppWindow) -> RemoteAppWindow? {
        var current = window
        var visited: Set<UInt32> = [window.id]
        while let owner = current.owner {
            guard visited.insert(owner).inserted, let parent = windows[owner] else { return nil }
            current = parent
        }
        return current
    }

    private func key(for window: RemoteAppWindow) -> String {
        guard let root = root(for: window) else { return "device" }
        if !root.appID.isEmpty { return "app:\(Self.normalized(root.appID))" }
        if !root.imageName.isEmpty { return "image:\(Self.normalized(root.imageName))" }
        return "device"
    }

    /// The App ID of the window a launch of `program` opened under another process:
    /// the one App ID among top-level windows that appeared since `baseline`, when it is no
    /// configured program's (the launched one included) and not the Windows shell's. Nil when
    /// it is unclear.
    public func handedOffAppID(for program: RemoteApp, programs: [RemoteApp], since baseline: Set<UInt32>) -> String? {
        let fresh = windows.values.filter { $0.visible && $0.owner == nil && !baseline.contains($0.id) }
            .filter { !Self.normalized($0.appID).isEmpty }
        let ids = Set(fresh.map { Self.normalized($0.appID) })
        guard ids.count == 1, let id = ids.first, let window = fresh.first,
              !Self.shellAppIDPrefixes.contains(where: id.hasPrefix),
              !(programs + [program]).contains(where: { Self.matches($0, window: window) }) else { return nil }
        return id
    }

    /// Windows' own shell surfaces, which can appear during any launch.
    private static let shellAppIDPrefixes = [
        "microsoft.windows.shellexperiencehost", "microsoft.windows.startmenuexperiencehost",
        "microsoft.windows.search", "microsoftwindows.client.cbs", "microsoft.windows.explorer",
        "microsoft.windows.lockapp",
    ]

    static func matches(_ program: RemoteApp, window: RemoteAppWindow) -> Bool {
        let windowAppID = normalized(window.appID)
        if !windowAppID.isEmpty, program.windowAppIDs.contains(windowAppID) { return true }
        let path = normalized(program.program)
        let arguments = normalized(program.arguments)
        if let range = arguments.range(of: "shell:appsfolder\\") {
            let appID = arguments[range.upperBound...].prefix { $0 != " " && $0 != "\t" && $0 != "\"" }
            return !appID.isEmpty && appID == normalized(window.appID)
        }
        if path.hasPrefix("||") { return path.dropFirst(2) == normalized(window.appID) }
        var executable = filename(path)
        guard !executable.isEmpty else { return false }
        if !executable.contains(".") { executable += ".exe" }
        let appID = normalized(window.appID)
        // Windows 11 can redirect the built-in System32 launcher to packaged Notepad.
        if executable == "notepad.exe" && appID == "microsoft.windowsnotepad_8wekyb3d8bbwe!app" {
            return true
        }
        return executable == filename(appID) || executable == filename(normalized(window.imageName))
    }

    static func normalized(_ value: String) -> String {
        value.trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: "\"")))
            .replacingOccurrences(of: "/", with: "\\").lowercased()
    }

    private static func filename(_ value: String) -> String {
        value.split(whereSeparator: { $0 == "\\" || $0 == "/" }).last.map(String.init) ?? value
    }
}

extension RemoteApp {
    /// At most this many learned App IDs per program; the oldest goes first.
    public static let maxWindowAppIDs = 4

    /// Remembers a window App ID for this program. False when it was known already.
    @discardableResult
    public mutating func rememberWindowAppID(_ appID: String) -> Bool {
        let id = RemoteAppWindows.normalized(appID)
        guard !id.isEmpty, !windowAppIDs.contains(id) else { return false }
        windowAppIDs.append(id)
        if windowAppIDs.count > Self.maxWindowAppIDs { windowAppIDs.removeFirst(windowAppIDs.count - Self.maxWindowAppIDs) }
        return true
    }
}
