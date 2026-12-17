import Foundation

/// Local devices and resources the remote session may use, like the
/// "设备和音频" and "文件夹" pages of Windows App.
public struct DeviceOptions: Codable, Hashable, Sendable {
    public enum ClipboardMode: String, Codable, CaseIterable, Sendable {
        case bidirectional
        /// Copy on the Mac, paste in the session; nothing comes back.
        case toRemote
        /// Copy in the session, paste on the Mac; nothing goes out.
        case toLocal
        case off

        public var title: String {
            switch self {
            case .bidirectional: return "双向"
            case .toRemote: return "仅 Mac → 远程"
            case .toLocal: return "仅远程 → Mac"
            case .off: return "关闭"
            }
        }

        /// FreeRDP option; text, images and files follow the same direction.
        var argument: String {
            switch self {
            case .bidirectional: return "+clipboard"
            case .toRemote: return "/clipboard:direction-to:remote,files-to:remote"
            case .toLocal: return "/clipboard:direction-to:local,files-to:local"
            case .off: return "-clipboard"
            }
        }

        /// The value of FreeRDP's `direction-to:` / `files-to:`.
        var directionToken: String {
            switch self {
            case .bidirectional: return "all"
            case .toRemote: return "remote"
            case .toLocal: return "local"
            case .off: return "off"
            }
        }

        public var allowsToRemote: Bool { self == .bidirectional || self == .toRemote }
        public var allowsToLocal: Bool { self == .bidirectional || self == .toLocal }
    }

    /// How copied text travels. Some RDP servers (ProRDP on a Mac) handle the RDP clipboard
    /// badly; the session's SSH tunnel can carry the text instead.
    public enum ClipboardTransport: String, Codable, CaseIterable, Sendable {
        case rdp
        /// Text only, over the session tunnel's SSH login, to a Mac server. The RDP clipboard
        /// is off then (see `ConnectionProfile.usesSSHClipboard`).
        case ssh

        public var title: String {
            switch self {
            case .rdp: return "RDP 协议"
            case .ssh: return "SSH 通道"
            }
        }
    }

    /// Copying files through the clipboard, within what `clipboard` allows: text and pictures
    /// can go both ways while files only go to the session, or not at all.
    public enum FilePasteMode: String, Codable, CaseIterable, Sendable {
        case followClipboard
        /// Files copied on the Mac can be pasted in the session; none come back.
        case toRemote
        /// Files copied in the session can be pasted in Finder; none go out.
        case toLocal
        case off

        public var title: String {
            switch self {
            case .followClipboard: return "跟随剪贴板"
            case .toRemote: return "仅 Mac → 远程"
            case .toLocal: return "仅远程 → Mac"
            case .off: return "不允许"
            }
        }

        /// What the picker offers under `clipboard`; `current` stays listed even when the
        /// clipboard no longer allows it, so the picker always shows the saved value.
        public static func choices(for clipboard: ClipboardMode, current: FilePasteMode) -> [FilePasteMode] {
            var result: [FilePasteMode] = [.followClipboard]
            if clipboard == .bidirectional { result += [.toRemote, .toLocal] }
            result.append(.off)
            if !result.contains(current) { result.insert(current, at: result.count - 1) }
            return result
        }
    }

    public enum SoundPlayback: String, Codable, CaseIterable, Sendable {
        case local
        case remote
        case off

        public var title: String {
            switch self {
            case .local: return "这台 Mac 上"
            case .remote: return "远程电脑上"
            case .off: return "不播放"
            }
        }

        var argument: String {
            switch self {
            case .local: return "/sound:sys:mac"
            case .remote: return "/audio-mode:server"
            case .off: return "/audio-mode:none"
            }
        }
    }

    public var clipboard: ClipboardMode
    public var clipboardTransport: ClipboardTransport
    /// Narrows `clipboard` for files only.
    public var filePaste: FilePasteMode
    public var sound: SoundPlayback
    public var microphone: Bool
    public var camera: Bool
    public var printers: Bool
    public var smartcards: Bool
    /// Master switch for `folders`, so the list survives turning sharing off.
    public var shareFolders: Bool
    public var folders: [SharedFolder]
    /// Share the connection's transfer folder as `\\tsclient\Soleil` (see `TransferFolder`).
    public var transferFolder: Bool

    public init(clipboard: ClipboardMode = .bidirectional, clipboardTransport: ClipboardTransport = .rdp,
                filePaste: FilePasteMode = .followClipboard,
                sound: SoundPlayback = .local,
                microphone: Bool = false, camera: Bool = false, printers: Bool = false,
                smartcards: Bool = false, shareFolders: Bool = false, folders: [SharedFolder] = [],
                transferFolder: Bool = false) {
        self.clipboard = clipboard
        self.clipboardTransport = clipboardTransport
        self.filePaste = filePaste
        self.sound = sound
        self.microphone = microphone
        self.camera = camera
        self.printers = printers
        self.smartcards = smartcards
        self.shareFolders = shareFolders
        self.folders = folders
        self.transferFolder = transferFolder
    }

    /// The direction files may take, after `clipboard` and `filePaste`.
    public var effectiveFilePaste: ClipboardMode {
        switch filePaste {
        case .followClipboard: return clipboard
        case .off: return .off
        case .toRemote: return clipboard.allowsToRemote ? .toRemote : .off
        case .toLocal: return clipboard.allowsToLocal ? .toLocal : .off
        }
    }

    /// FreeRDP option for the clipboard. Connections that follow the clipboard keep the
    /// option they always had.
    var clipboardArgument: String {
        if clipboard == .off { return ClipboardMode.off.argument }
        if effectiveFilePaste == clipboard { return clipboard.argument }
        return "/clipboard:direction-to:\(clipboard.directionToken),files-to:\(effectiveFilePaste.directionToken)"
    }

    /// Whether this clipboard lets nothing through, text or files, in a direction `limit` closes.
    /// A running session may take a document's program only when this holds for the document.
    public func clipboardWithin(_ limit: DeviceOptions) -> Bool {
        func within(_ mode: ClipboardMode, _ bound: ClipboardMode) -> Bool {
            (!mode.allowsToRemote || bound.allowsToRemote) && (!mode.allowsToLocal || bound.allowsToLocal)
        }
        return within(clipboard, limit.clipboard) && within(effectiveFilePaste, limit.effectiveFilePaste)
    }

    /// Folders that are actually shared when connecting.
    public var activeFolders: [SharedFolder] { shareFolders ? folders : [] }

    /// Problems to fix before connecting; empty means go ahead.
    ///
    /// - Parameter engineEnforcesReadOnly: only the bundled engine reads
    ///   `SOLEIL_READONLY_DRIVES`; any other engine would share the folder writable.
    public func launchProblems(engineEnforcesReadOnly: Bool,
                               isDirectory: (String) -> Bool = DeviceOptions.isExistingDirectory) -> [String] {
        var problems: [String] = []
        for folder in activeFolders {
            if !isDirectory(folder.path) {
                problems.append("共享文件夹“\(folder.name)”不存在或不是文件夹：\(folder.path)")
            }
            if folder.readOnly && !engineEnforcesReadOnly {
                problems.append("共享文件夹“\(folder.name)”设为只读，但当前会话引擎不是内置引擎，无法保证只读。"
                                + "请在设置里改回内置引擎，或取消只读。")
            }
        }
        return problems
    }

    public static func isExistingDirectory(_ path: String) -> Bool {
        var isDirectory: ObjCBool = false
        return FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) && isDirectory.boolValue
    }

    enum CodingKeys: String, CodingKey {
        case clipboard, clipboardTransport, filePaste, sound, microphone, camera, printers, smartcards, shareFolders, folders, transferFolder
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let defaults = DeviceOptions()
        clipboard = (try? c.decodeIfPresent(ClipboardMode.self, forKey: .clipboard)) ?? defaults.clipboard
        clipboardTransport = (try? c.decodeIfPresent(ClipboardTransport.self, forKey: .clipboardTransport))
            ?? defaults.clipboardTransport
        filePaste = (try? c.decodeIfPresent(FilePasteMode.self, forKey: .filePaste)) ?? defaults.filePaste
        sound = (try? c.decodeIfPresent(SoundPlayback.self, forKey: .sound)) ?? defaults.sound
        microphone = try c.decodeIfPresent(Bool.self, forKey: .microphone) ?? defaults.microphone
        camera = try c.decodeIfPresent(Bool.self, forKey: .camera) ?? defaults.camera
        printers = try c.decodeIfPresent(Bool.self, forKey: .printers) ?? defaults.printers
        smartcards = try c.decodeIfPresent(Bool.self, forKey: .smartcards) ?? defaults.smartcards
        shareFolders = try c.decodeIfPresent(Bool.self, forKey: .shareFolders) ?? defaults.shareFolders
        folders = try c.decodeIfPresent([SharedFolder].self, forKey: .folders) ?? defaults.folders
        transferFolder = try c.decodeIfPresent(Bool.self, forKey: .transferFolder) ?? defaults.transferFolder
    }
}

/// A local folder shown in the session as `\\tsclient\<name>`.
public struct SharedFolder: Codable, Hashable, Sendable, Identifiable {
    public var id: UUID
    /// Share name. ASCII letters, digits, `.`, `_` and `-` only: the name goes
    /// into the 8-bit device announce and into a comma-separated FreeRDP option.
    public var name: String
    /// Absolute local path.
    public var path: String
    /// Needs the bundled engine (`SOLEIL_READONLY_DRIVES`).
    public var readOnly: Bool

    public static let maxNameLength = 32

    public init(id: UUID = UUID(), name: String, path: String, readOnly: Bool = false) {
        self.id = id
        self.name = name
        self.path = path
        self.readOnly = readOnly
    }

    /// A folder for `path` named after its last component, unique among `existing`.
    public static func suggested(for path: String, existing: [SharedFolder]) -> SharedFolder {
        let base = suggestedName(for: (path as NSString).lastPathComponent)
        let taken = Set(existing.map { $0.name.lowercased() })
        var name = base
        var counter = 2
        while taken.contains(name.lowercased()) {
            let suffix = "-\(counter)"
            name = String(base.prefix(maxNameLength - suffix.count)) + suffix
            counter += 1
        }
        return SharedFolder(name: name, path: path)
    }

    /// `文稿` → `wen_gao`, `My Files` → `My_Files`, nothing usable → `Folder`.
    public static func suggestedName(for component: String) -> String {
        let latin = component.applyingTransform(.toLatin, reverse: false) ?? component
        let plain = latin.applyingTransform(.stripDiacritics, reverse: false) ?? latin
        var result = ""
        var lastWasUnderscore = false
        for scalar in plain.unicodeScalars {
            if isAllowedNameScalar(scalar) {
                result.unicodeScalars.append(scalar)
                lastWasUnderscore = false
            } else if !lastWasUnderscore && !result.isEmpty {
                result.append("_")
                lastWasUnderscore = true
            }
        }
        while result.hasSuffix("_") { result.removeLast() }
        result = String(result.prefix(maxNameLength))
        return result.isEmpty ? "Folder" : result
    }

    static func isAllowedNameScalar(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar {
        case "a"..."z", "A"..."Z", "0"..."9", ".", "_", "-": return true
        default: return false
        }
    }

    var hasValidName: Bool {
        !name.isEmpty && name.count <= Self.maxNameLength && name.unicodeScalars.allSatisfy(Self.isAllowedNameScalar)
    }

    /// Absolute, no comma (FreeRDP splits `/drive:` values on commas), no line break.
    var hasValidPath: Bool {
        path.hasPrefix("/") && !path.contains(",") && !path.containsLineBreak
    }
}

/// A per-connection folder on this Mac, shared into the session as
/// `\\tsclient\Soleil`. The file browser's "发送到远程桌面" downloads into it.
public enum TransferFolder {
    public static let shareName = "Soleil"

    /// `~/Downloads/Soleil/<connection name>`.
    public static func url(for profile: ConnectionProfile,
                           home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
        home.appendingPathComponent("Downloads", isDirectory: true)
            .appendingPathComponent("Soleil", isDirectory: true)
            .appendingPathComponent(folderName(for: profile.name), isDirectory: true)
    }

    /// Creates the folder if needed and returns it.
    @discardableResult
    public static func prepare(for profile: ConnectionProfile) throws -> URL {
        let url = url(for: profile)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    /// The connection name as one folder name: no `/`, `:`, `,` (FreeRDP splits
    /// `/drive:` on commas), control characters or leading dots.
    static func folderName(for name: String) -> String {
        var result = String(name.unicodeScalars.map { scalar -> Character in
            if "/:,".unicodeScalars.contains(scalar) || CharacterSet.controlCharacters.contains(scalar) { return "_" }
            return Character(scalar)
        })
        result = result.trimmingCharacters(in: .whitespaces)
        while result.hasPrefix(".") { result.removeFirst() }
        return result.isEmpty ? "连接" : result
    }
}
