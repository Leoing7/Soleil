import Foundation

/// Microsoft `.rdp` files, `key:type:value` per line (`s` text, `i` number, `b` binary).
///
/// Import is conservative: a file from someone else cannot share this Mac's disks,
/// start a program instead of the desktop, or carry a password. What it asked for and
/// Soleil did not do is listed for the user.
public struct RDPFile: Equatable, Sendable {
    public struct Entry: Equatable, Sendable {
        /// Lowercased.
        public var key: String
        public var type: String
        public var value: String
    }

    public var entries: [Entry]

    public subscript(key: String) -> String? {
        entries.last { $0.key == key }?.value
    }

    func value(_ key: String, _ type: String) -> String? {
        guard let entry = entries.last(where: { $0.key == key }), entry.type == type else { return nil }
        return entry.value.trimmingCharacters(in: .whitespaces)
    }

    /// An explicit address or port of the wrong type must not select a fallback endpoint.
    func endpoint() -> (host: String, port: Int)? {
        let key = entries.contains { $0.key == "full address" } ? "full address" : "alternate full address"
        guard let raw = value(key, "s"), let address = Self.address(raw),
              let host = DiagnosticEndpoint.normalizedHost(address.host) else { return nil }
        if let port = address.port { return (host.lowercased(), port) }
        if entries.contains(where: { $0.key == "server port" }) {
            guard let port = value("server port", "i").flatMap(Int.init), (1...65535).contains(port)
            else { return nil }
            return (host.lowercased(), port)
        }
        return (host.lowercased(), ConnectionProfile.defaultPort)
    }

    private func number(_ key: String) -> Int? {
        self[key].flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }
    }

    // MARK: Reading

    public static func parse(_ data: Data) -> RDPFile {
        var entries: [Entry] = []
        for raw in text(of: data).components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            let parts = line.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
            guard parts.count == 3 else { continue }
            let key = parts[0].trimmingCharacters(in: .whitespaces).lowercased()
            let type = parts[1].trimmingCharacters(in: .whitespaces).lowercased()
            guard !key.isEmpty, ["s", "i", "b"].contains(type) else { continue }
            // Import can report the presence of a Windows password, but never retains its payload.
            let value = key == "password 51" ? "" : String(parts[2])
            entries.append(Entry(key: key, type: type, value: value))
        }
        return RDPFile(entries: entries)
    }

    /// mstsc writes UTF-16 LE with a byte order mark; other tools write UTF-8.
    static func text(of data: Data) -> String {
        let bytes = [UInt8](data.prefix(3))
        if bytes.starts(with: [0xFF, 0xFE]) { return String(data: data.dropFirst(2), encoding: .utf16LittleEndian) ?? "" }
        if bytes.starts(with: [0xFE, 0xFF]) { return String(data: data.dropFirst(2), encoding: .utf16BigEndian) ?? "" }
        if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { return String(data: data.dropFirst(3), encoding: .utf8) ?? "" }
        // UTF-16 LE without a mark: every other byte of ASCII text is zero.
        if data.count > 3, data[data.startIndex + 1] == 0, data[data.startIndex + 3] == 0 {
            return String(data: data, encoding: .utf16LittleEndian) ?? ""
        }
        return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .windowsCP1252) ?? ""
    }

    // MARK: Import

    public struct Import: Equatable, Sendable {
        public var profile: ConnectionProfile
        /// Keys Soleil does not use.
        public var ignoredKeys: [String]
        /// What the file asked for and Soleil did not do.
        public var notes: [String]
    }

    public enum ImportError: Error, Equatable, LocalizedError {
        case noAddress

        public var errorDescription: String? {
            "这个 .rdp 文件里没有远程电脑的地址（full address）。"
        }
    }

    /// Keys read below; everything else is listed as ignored.
    static let handledKeys: Set<String> = [
        "full address", "alternate full address", "server port", "username", "domain", "screen mode id",
        "desktopwidth", "desktopheight", "dynamic resolution", "audiomode", "audiocapturemode",
        "redirectclipboard", "redirectprinters", "redirectsmartcards", "drivestoredirect",
        "gatewayhostname", "gatewayusagemethod", "remoteapplicationmode", "remoteapplicationprogram",
        "remoteapplicationname", "remoteapplicationcmdline", "alternate shell", "password 51",
    ]

    /// A library import respects the file's clipboard/sound settings but cannot add local
    /// resource redirection or launch arguments.
    public func importLibraryProfile(name: String) throws(ImportError) -> Import {
        var result = try importProfile(name: name)
        result.profile.devices = DeviceOptions(clipboard: result.profile.devices.clipboard,
                                               sound: result.profile.devices.sound)
        result.profile.extraArguments = ""
        return result
    }

    public func importProfile(name: String) throws(ImportError) -> Import {
        guard let address = Self.address(self["full address"] ?? self["alternate full address"] ?? "") else {
            throw .noAddress
        }
        var notes: [String] = []
        var profile = ConnectionProfile(name: name.isEmpty ? address.host : name, host: address.host,
                                        port: address.port ?? number("server port") ?? ConnectionProfile.defaultPort)
        var username = self["username"]?.trimmingCharacters(in: .whitespaces) ?? ""
        if let domain = self["domain"]?.trimmingCharacters(in: .whitespaces), !domain.isEmpty, !username.isEmpty,
           !username.contains("\\"), !username.contains("@") {
            username = domain + "\\" + username
        }
        profile.username = username

        let fullscreen = number("screen mode id") == 2
        profile.display.windowMode = fullscreen ? .fullscreen : .windowed
        if !fullscreen, let width = number("desktopwidth"), let height = number("desktopheight"),
           ResolutionOption.widthRange.contains(width), ResolutionOption.heightRange.contains(height) {
            profile.resolution = ResolutionOption(mode: .fixed, width: width, height: height)
        }

        switch number("audiomode") {
        case 1: profile.devices.sound = .remote
        case 2: profile.devices.sound = .off
        case 0: profile.devices.sound = .local
        default: break
        }
        if let capture = number("audiocapturemode") { profile.devices.microphone = capture == 1 }
        if let clipboard = number("redirectclipboard") { profile.devices.clipboard = clipboard == 0 ? .off : .bidirectional }
        if let printers = number("redirectprinters") { profile.devices.printers = printers == 1 }
        if let smartcards = number("redirectsmartcards") { profile.devices.smartcards = smartcards == 1 }

        if let drives = self["drivestoredirect"]?.trimmingCharacters(in: .whitespaces), !drives.isEmpty {
            notes.append("文件要求共享本机磁盘（\(drives)），Soleil 没有照做。需要时在“设备与文件夹”里添加共享文件夹。")
        }
        if let gateway = self["gatewayhostname"]?.trimmingCharacters(in: .whitespaces), !gateway.isEmpty {
            switch number("gatewayusagemethod") {
            case 0, 4:
                break
            case 1, nil:
                if Self.isPlainHost(gateway) {
                    profile.extraArguments = "/gateway:g:\(gateway)"
                    notes.append("RD 网关 \(gateway) 已写进额外参数（/gateway）。")
                } else {
                    notes.append("RD 网关地址“\(gateway)”含有不允许的字符，已忽略。")
                }
            default:
                notes.append("文件建议直连失败时改走 RD 网关 \(gateway)。Soleil 不会自动切换，"
                             + "需要时在额外参数里加 /gateway:g:\(gateway)。")
            }
        }
        if number("remoteapplicationmode") == 1,
           let program = self["remoteapplicationprogram"]?.trimmingCharacters(in: .whitespaces), !program.isEmpty {
            let appName = self["remoteapplicationname"]?.trimmingCharacters(in: .whitespaces) ?? ""
            profile.remoteApps = [RemoteApp(name: appName.isEmpty ? program : appName, program: program,
                                            arguments: self["remoteapplicationcmdline"] ?? "")]
            notes.append("文件打开的是远程程序“\(profile.remoteApps[0].name)”，已加入远程程序列表。")
        }
        if let shell = self["alternate shell"]?.trimmingCharacters(in: .whitespaces), !shell.isEmpty {
            notes.append("文件要求登录后运行“\(shell)”代替桌面，Soleil 没有照做。")
        }
        if self["password 51"] != nil {
            notes.append("文件里的加密密码只能在原来那台 Windows 电脑上解开，已忽略；第一次连接时会询问密码。")
        }

        let ignored = Array(Set(entries.map(\.key)).subtracting(Self.handledKeys)).sorted()
        return Import(profile: profile, ignoredKeys: ignored, notes: notes)
    }

    struct Address: Equatable {
        var host: String
        var port: Int?
    }

    /// `host`, `host:port`, `[v6]:port` or a bare IPv6 address.
    static func address(_ text: String) -> Address? {
        let value = text.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty, value.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
        if value.hasPrefix("[") {
            guard let close = value.firstIndex(of: "]") else { return nil }
            let host = String(value[value.index(after: value.startIndex)..<close])
            let rest = value[value.index(after: close)...]
            guard !host.isEmpty else { return nil }
            if rest.isEmpty { return Address(host: host, port: nil) }
            guard rest.hasPrefix(":"), let port = Int(rest.dropFirst()), (1...65535).contains(port) else { return nil }
            return Address(host: host, port: port)
        }
        let colons = value.filter { $0 == ":" }.count
        if colons == 1, let index = value.lastIndex(of: ":") {
            let host = String(value[..<index])
            guard !host.isEmpty, let port = Int(value[value.index(after: index)...]), (1...65535).contains(port)
            else { return nil }
            return Address(host: host, port: port)
        }
        return Address(host: value, port: nil)
    }

    static func isPlainHost(_ text: String) -> Bool {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-:[]_"))
        return !text.isEmpty && text.unicodeScalars.allSatisfy { $0.isASCII && allowed.contains($0) }
    }

    // MARK: Export

    /// Settings Windows App and mstsc understand. No password, no SSH tunnel, no routes.
    public static func export(_ profile: ConnectionProfile) -> String {
        let host = profile.host.contains(":") ? "[\(profile.host)]" : profile.host
        let address = profile.port == ConnectionProfile.defaultPort ? host : "\(host):\(profile.port)"
        let fullscreen = profile.display.windowMode == .fullscreen
        // The format has one clipboard switch: any limit on text or files exports as off.
        let clipboardOn = profile.devices.clipboard == .bidirectional && profile.devices.effectiveFilePaste == .bidirectional
        var lines = [
            "full address:s:\(address)",
            "username:s:\(profile.username)",
            "screen mode id:i:\(fullscreen ? 2 : 1)",
            "desktopwidth:i:\(profile.resolution.width)",
            "desktopheight:i:\(profile.resolution.height)",
            "dynamic resolution:i:\(profile.resolution.mode == .matchScreen ? 1 : 0)",
            "audiomode:i:\(audioMode(profile.devices.sound))",
            "audiocapturemode:i:\(profile.devices.microphone ? 1 : 0)",
            "redirectclipboard:i:\(clipboardOn ? 1 : 0)",
            "redirectprinters:i:\(profile.devices.printers ? 1 : 0)",
            "redirectsmartcards:i:\(profile.devices.smartcards ? 1 : 0)",
        ]
        if let gateway = gatewayHost(in: profile.extraArguments) {
            lines += ["gatewayhostname:s:\(gateway)", "gatewayusagemethod:i:1"]
        }
        return lines.joined(separator: "\r\n") + "\r\n"
    }

    /// UTF-16 LE with a byte order mark, like mstsc.
    public static func exportData(_ profile: ConnectionProfile) -> Data {
        Data([0xFF, 0xFE]) + (export(profile).data(using: .utf16LittleEndian) ?? Data())
    }

    private static func audioMode(_ sound: DeviceOptions.SoundPlayback) -> Int {
        switch sound {
        case .local: return 0
        case .remote: return 1
        case .off: return 2
        }
    }

    static func gatewayHost(in arguments: String) -> String? {
        for word in arguments.split(whereSeparator: \.isWhitespace) where word.hasPrefix("/gateway:") {
            for option in word.dropFirst("/gateway:".count).split(separator: ",") where option.hasPrefix("g:") {
                let host = String(option.dropFirst(2))
                return isPlainHost(host) ? host : nil
            }
        }
        return nil
    }
}
