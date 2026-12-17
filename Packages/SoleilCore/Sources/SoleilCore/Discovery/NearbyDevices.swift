import Foundation

/// What a nearby device offers.
public enum NearbyService: String, CaseIterable, Comparable, Sendable {
    case remoteDesktop, ssh, screenSharing, fileSharing

    public var title: String {
        switch self {
        case .remoteDesktop: return "远程桌面"
        case .ssh: return "SSH"
        case .screenSharing: return "屏幕共享"
        case .fileSharing: return "文件共享"
        }
    }

    /// Browsed with Bonjour. `_rdp._tcp` is not standard (ProRDP does not announce it).
    public static let bonjourTypes = ["_rdp._tcp", "_ssh._tcp", "_sftp-ssh._tcp", "_rfb._tcp", "_smb._tcp",
                                      "_device-info._tcp"]

    public init?(bonjourType: String) {
        switch bonjourType.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased() {
        case "_rdp._tcp": self = .remoteDesktop
        case "_ssh._tcp", "_sftp-ssh._tcp": self = .ssh
        case "_rfb._tcp": self = .screenSharing
        case "_smb._tcp": self = .fileSharing
        default: return nil
        }
    }

    public static func < (a: Self, b: Self) -> Bool {
        allCases.firstIndex(of: a)! < allCases.firstIndex(of: b)!
    }
}

/// One machine on the local network, merged from its Bonjour services and open ports.
public struct NearbyDevice: Identifiable, Hashable, Sendable {
    public let id: UUID
    /// The Bonjour name (the computer's name), else its address.
    public var name: String
    /// Lowercased Bonjour instance names seen for it.
    public var bonjourNames: Set<String> = []
    /// `Mac-mini.local`, without the trailing dot.
    public var localHost: String?
    public var addresses: [String] = []
    /// `_device-info` model, such as `Macmini9,1`.
    public var model: String?
    public var services: Set<NearbyService> = []
    public var rdpPort: Int?
    public var sshPort: Int?
    public var mac: MACAddress?

    init(name: String) {
        id = UUID()
        self.name = name
    }

    /// What to connect to: the `.local` name when there is one, else the IP.
    public var address: String { localHost ?? addresses.first ?? name }

    public var sortedServices: [NearbyService] { services.sorted() }

    private var guess: NearbyModelGuess { NearbyModelGuess(model: model, names: [name, localHost ?? ""]) }

    public var modelTitle: String? { guess.title }

    public var iconID: String {
        if let icon = guess.icon { return icon }
        return system == .windows ? "pc" : "desktop"
    }

    public var system: RemoteSystem? {
        if let system = guess.system { return system }
        // Port 3389 and nothing announced: most likely a Windows PC.
        if services == [.remoteDesktop] || (rdpPort != nil && bonjourNames.isEmpty) { return .windows }
        return nil
    }

    /// A new device for the editor: name, address, ports, SSH server, icon and MAC.
    /// The SSH server is set without the tunnel and without a user name.
    public func draftProfile() -> ConnectionProfile {
        var profile = ConnectionProfile(name: name, host: address, port: rdpPort ?? ConnectionProfile.defaultPort,
                                        iconID: iconID)
        if let sshPort {
            profile.tunnel.host = address
            profile.tunnel.port = sshPort == 22 ? nil : sshPort
        }
        if let mac { profile.wake.mac = mac.description }
        return profile
    }

    /// Already in the device list: same address, SSH server or MAC.
    public func isSaved(in profiles: [ConnectionProfile]) -> Bool {
        let names = Set(([localHost].compactMap { $0 } + addresses).map(Self.normalized))
        return profiles.contains { profile in
            names.contains(Self.normalized(profile.host)) || names.contains(Self.normalized(profile.tunnel.host))
                || (mac != nil && profile.wake.macAddress == mac)
        }
    }

    static func normalized(_ host: String) -> String {
        host.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
    }
}

/// Bonjour sightings and scan results folded into one row per machine.
public struct NearbyDeviceList: Equatable, Sendable {
    public private(set) var devices: [NearbyDevice] = []

    public init() {}

    /// A Bonjour service, after resolving its host (nil for `_device-info`, which has none).
    public mutating func addBonjour(instance: String, type: String, host: String?, addresses: [String] = [],
                                    port: Int? = nil, model: String? = nil) {
        let key = instance.lowercased()
        let local = host.map { $0.trimmingCharacters(in: CharacterSet(charactersIn: ".")) }.flatMap { $0.isEmpty ? nil : $0 }
        update(matching: { device in
            device.bonjourNames.contains(key)
                || (local != nil && device.localHost?.lowercased() == local?.lowercased())
                || !Set(device.addresses).isDisjoint(with: addresses)
        }, create: NearbyDevice(name: instance)) { device in
            device.bonjourNames.insert(key)
            if device.bonjourNames.count == 1 || device.name == device.addresses.first { device.name = instance }
            if let local { device.localHost = local }
            device.addresses = Array(Set(device.addresses).union(addresses)).sorted(by: Self.ipOrder)
            if let model, !model.isEmpty { device.model = model }
            if let service = NearbyService(bonjourType: type) {
                device.services.insert(service)
                switch service {
                case .remoteDesktop: device.rdpPort = port ?? device.rdpPort
                case .ssh: device.sshPort = port ?? device.sshPort ?? 22
                case .screenSharing, .fileSharing: break
                }
            }
        }
    }

    /// An open TCP port found by probing or scanning.
    public mutating func addOpenPort(_ port: Int, at ip: String) {
        update(matching: { $0.addresses.contains(ip) }, create: NearbyDevice(name: ip)) { device in
            if !device.addresses.contains(ip) { device.addresses = (device.addresses + [ip]).sorted(by: Self.ipOrder) }
            switch port {
            case ConnectionProfile.defaultPort:
                device.services.insert(.remoteDesktop)
                device.rdpPort = device.rdpPort ?? port
            case 22:
                device.services.insert(.ssh)
                device.sshPort = device.sshPort ?? port
            default: break
            }
        }
    }

    public mutating func setMAC(_ mac: MACAddress, for ip: String) {
        guard let index = devices.firstIndex(where: { $0.addresses.contains(ip) }) else { return }
        devices[index].mac = mac
    }

    /// Updates the first device that matches, folding any other matches into it.
    private mutating func update(matching: (NearbyDevice) -> Bool, create: @autoclosure () -> NearbyDevice,
                                 _ change: (inout NearbyDevice) -> Void) {
        let matches = devices.indices.filter { matching(devices[$0]) }
        guard let first = matches.first else {
            var device = create()
            change(&device)
            devices.append(device)
            return
        }
        var device = devices[first]
        for index in matches.dropFirst() { device.absorb(devices[index]) }
        change(&device)
        devices[first] = device
        for index in matches.dropFirst().reversed() { devices.remove(at: index) }
    }

    static func ipOrder(_ a: String, _ b: String) -> Bool {
        let left = a.split(separator: ".").compactMap { Int($0) }, right = b.split(separator: ".").compactMap { Int($0) }
        return left.count == 4 && right.count == 4 ? left.lexicographicallyPrecedes(right) : a < b
    }
}

extension NearbyDevice {
    fileprivate mutating func absorb(_ other: NearbyDevice) {
        if bonjourNames.isEmpty, !other.bonjourNames.isEmpty { name = other.name }
        bonjourNames.formUnion(other.bonjourNames)
        localHost = localHost ?? other.localHost
        addresses = Array(Set(addresses).union(other.addresses)).sorted(by: NearbyDeviceList.ipOrder)
        model = model ?? other.model
        services.formUnion(other.services)
        rdpPort = rdpPort ?? other.rdpPort
        sshPort = sshPort ?? other.sshPort
        mac = mac ?? other.mac
    }
}

/// The machine type from `_device-info`'s model or, failing that, from its name.
struct NearbyModelGuess {
    var title: String?
    var icon: String?
    var system: RemoteSystem?

    /// Recent identifiers that do not name the machine (`MacNN,N`).
    static let knownModels: [String: (String, String)] = [
        "Mac13,1": ("Mac Studio", "macstudio"), "Mac13,2": ("Mac Studio", "macstudio"),
        "Mac14,13": ("Mac Studio", "macstudio"), "Mac14,14": ("Mac Studio", "macstudio"),
        "Mac15,14": ("Mac Studio", "macstudio"), "Mac16,9": ("Mac Studio", "macstudio"),
        "Mac14,3": ("Mac mini", "macmini"), "Mac14,12": ("Mac mini", "macmini"),
        "Mac16,10": ("Mac mini", "macmini"), "Mac16,11": ("Mac mini", "macmini"),
        "Mac14,8": ("Mac Pro", "server"),
    ]

    init(model: String?, names: [String]) {
        let model = model?.trimmingCharacters(in: .whitespaces) ?? ""
        if model == "MacSamba" {
            // Samba on Linux or a NAS announces itself with this model.
            title = "Samba 文件服务器"
            icon = "server"
            return
        }
        if let known = Self.knownModels[model] {
            (title, icon, system) = (known.0, known.1, .macOS)
            return
        }
        let lowered = model.lowercased()
        let prefixes: [(String, String, String)] = [
            ("macmini", "Mac mini", "macmini"), ("macbook", "MacBook", "laptop"), ("imac", "iMac", "display"),
            ("macpro", "Mac Pro", "server"), ("macstudio", "Mac Studio", "macstudio"),
        ]
        if let match = prefixes.first(where: { lowered.hasPrefix($0.0) }) {
            (title, icon, system) = (match.1, match.2, .macOS)
            return
        }
        if lowered.hasPrefix("mac") {
            (title, system) = ("Mac", .macOS)
        }
        // Computer names such as "Leo's Mac mini" or "DESKTOP-4F2K1".
        let text = names.joined(separator: " ").lowercased()
        let squeezed = text.replacingOccurrences(of: " ", with: "").replacingOccurrences(of: "-", with: "")
        let byName: [(String, String, String)] = [
            ("macmini", "Mac mini", "macmini"), ("macstudio", "Mac Studio", "macstudio"),
            ("macbook", "MacBook", "laptop"), ("imac", "iMac", "display"), ("macpro", "Mac Pro", "server"),
        ]
        if let match = byName.first(where: { squeezed.contains($0.0) }) {
            title = title ?? match.1
            icon = match.2
            system = .macOS
        } else if text.hasPrefix("desktop-") || text.hasPrefix("laptop-") {
            system = .windows
            icon = text.hasPrefix("laptop-") ? "laptop" : "pc"
        }
    }
}
