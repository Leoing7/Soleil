import Foundation
import Network

public enum DeviceError: LocalizedError {
    case invalid, appLimit, badMAC, badPath, missingPassword
    public var errorDescription: String? {
        switch self {
        case .invalid: "远程桌面设备字段无效"
        case .appLimit: "每台设备最多保存 100 条远程程序"
        case .badMAC: "请填写六组十六进制 MAC 地址"
        case .badPath: "请填写有效的程序别名或 Windows 绝对路径"
        case .missingPassword: "没有已保存的设备密码"
        }
    }
}

private func field(_ text: String, _ max: Int, required: Bool = false) throws {
    guard text.utf16.count <= max, !required || !text.trimmingCharacters(in: .whitespaces).isEmpty,
          text.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { throw DeviceError.invalid }
}

private func freshID() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased() }

public struct RemoteProgram: Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var program: String
    public var args: String
    public var workingDir: String

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? freshID()
        name = try c.decode(String.self, forKey: .name)
        program = try c.decode(String.self, forKey: .program)
        args = try c.decodeIfPresent(String.self, forKey: .args) ?? ""
        workingDir = try c.decodeIfPresent(String.self, forKey: .workingDir) ?? ""
        try validate()
    }

    func validate() throws {
        guard PairPayload.validID(id) else { throw DeviceError.invalid }
        try field(name, 256, required: true)
        try field(program, 512, required: true)
        try field(args, 1024)
        try field(workingDir, 512)
        if program.hasPrefix("||") {
            let alias = program.dropFirst(2)
            guard alias.wholeMatch(of: /[A-Za-z0-9._-]{1,64}/) != nil, alias != ".", alias != ".." else {
                throw DeviceError.badPath
            }
        } else { try windowsPath(program, executable: true) }
        if !workingDir.isEmpty { try windowsPath(workingDir, executable: false) }
    }

    private func windowsPath(_ value: String, executable: Bool) throws {
        guard value.prefixMatch(of: /[a-zA-Z]:\\/) != nil,
              !executable || value.lowercased().hasSuffix(".exe") else { throw DeviceError.badPath }
        var parts = value.dropFirst(3).split(separator: "\\", omittingEmptySubsequences: false)
        if !executable && parts.last == "" { parts.removeLast() }
        for part in parts {
            guard !part.isEmpty, !part.hasSuffix(" "), !part.hasSuffix("."),
                  !part.contains(where: { "<>|\"?:*/".contains($0) }),
                  part.uppercased().prefixMatch(of: /(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/) == nil
            else { throw DeviceError.badPath }
        }
    }
}

public struct DesktopDevice: Codable, Equatable, Sendable {
    public struct Route: Codable, Equatable, Sendable {
        public var kind: String
        public var hostId: String?
    }
    // Typed desktop preferences prevent extra keys (including secrets) from being persisted.
    public struct Display: Codable, Equatable, Sendable {
        var mode: String?
        var width, height, scale: Int?
        var multimon, smartSizing, dynamicResolution: Bool?
    }
    public struct Experience: Codable, Equatable, Sendable {
        var network: String?
        var wallpaper, fontSmoothing, bitmapCache, reconnect: Bool?
    }
    public struct Redirect: Codable, Equatable, Sendable {
        var clipboard, drives, microphone, printers, smartcards: Bool?
        var audio: String?
    }

    public var id, name, host, username, group, wolMac, notes: String
    public var port: Int
    public var route: Route
    public var apps: [RemoteProgram]
    public var savePassword: Bool
    public var color: String?
    public var display: Display?
    public var experience: Experience?
    public var redirect: Redirect?
    public var createdAt, lastConnectedAt: Int64?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? freshID()
        name = try c.decode(String.self, forKey: .name)
        host = try c.decode(String.self, forKey: .host)
        if host.hasPrefix("["), host.hasSuffix("]"), IPv6Address(String(host.dropFirst().dropLast())) != nil {
            host = String(host.dropFirst().dropLast())
        }
        port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 3389
        username = try c.decodeIfPresent(String.self, forKey: .username) ?? ""
        group = try c.decodeIfPresent(String.self, forKey: .group) ?? ""
        wolMac = try c.decodeIfPresent(String.self, forKey: .wolMac) ?? ""
        notes = try c.decodeIfPresent(String.self, forKey: .notes) ?? ""
        route = try c.decodeIfPresent(Route.self, forKey: .route) ?? .init(kind: "direct")
        apps = try c.decodeIfPresent([RemoteProgram].self, forKey: .apps) ?? []
        savePassword = try c.decodeIfPresent(Bool.self, forKey: .savePassword) ?? false
        color = try c.decodeIfPresent(String.self, forKey: .color)
        display = try c.decodeIfPresent(Display.self, forKey: .display)
        experience = try c.decodeIfPresent(Experience.self, forKey: .experience)
        redirect = try c.decodeIfPresent(Redirect.self, forKey: .redirect)
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt)
        lastConnectedAt = try c.decodeIfPresent(Int64.self, forKey: .lastConnectedAt)
        try validate()
    }

    func validate() throws {
        guard apps.count <= 100 else { throw DeviceError.appLimit }
        guard PairPayload.validID(id), Set(apps.map(\.id)).count == apps.count, (1...65535).contains(port),
              (route.kind == "direct" && route.hostId == nil) ||
              (route.kind == "ssh" && PairPayload.validID(route.hostId ?? "")) else { throw DeviceError.invalid }
        try field(name, 128, required: true)
        try field(host, 253, required: true)
        guard IPv6Address(host) != nil || host.wholeMatch(of: /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.?/) != nil
        else { throw DeviceError.invalid }
        try field(username, 256)
        try field(group, 64)
        try field(notes, 2000)
        for value in [color, display?.mode, experience?.network, redirect?.audio].compactMap({ $0 }) {
            try field(value, 32)
        }
        if !wolMac.isEmpty { _ = try WakeOnLAN.packet(wolMac) }
        try apps.forEach { try $0.validate() }
    }

    var metadata: [String] {
        var values = [id, name, host, username, group, wolMac, notes, route.kind]
        values += [route.hostId, color, display?.mode, experience?.network, redirect?.audio].compactMap { $0 }
        return values + apps.flatMap { [$0.id, $0.name, $0.program, $0.args, $0.workingDir] }
    }

    func sameTarget(as other: DesktopDevice) -> Bool {
        host == other.host && port == other.port && username == other.username && route == other.route
    }
}

public enum WakeOnLAN {
    public static func packet(_ mac: String) throws -> Data {
        guard mac.wholeMatch(of: /(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}|(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}/) != nil
        else { throw DeviceError.badMAC }
        let bytes = mac.split { $0 == ":" || $0 == "-" }.compactMap { UInt8($0, radix: 16) }
        guard bytes.count == 6 else { throw DeviceError.badMAC }
        var data = Data(repeating: 0xff, count: 6)
        for _ in 0..<16 { data.append(contentsOf: bytes) }
        return data
    }
}
