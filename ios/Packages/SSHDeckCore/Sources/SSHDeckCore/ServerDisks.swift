import Foundation

public struct ServerDisk: Encodable, Sendable {
    public struct Release: Encodable, Equatable, Sendable {
        public let action: String
        public let target: String
    }
    public let id, name, kind: String
    public let device, mountPoint: String?
    public let size, available: Int?
    public var canMount = false
    public var release: Release?
    public var alsoEjects: [String] = []
}

public enum ServerDisks {
    public enum Failure: LocalizedError {
        case invalid, stale, confirmation, unreadable, denied
        public var errorDescription: String? {
            switch self {
            case .invalid: "磁盘名称或操作无效"
            case .stale: "磁盘状态已变更或操作受保护，请刷新列表"
            case .confirmation: "请先确认卸载或推出磁盘"
            case .unreadable: "无法读取服务器磁盘列表"
            case .denied: "服务器未允许该磁盘操作，请检查权限和占用情况"
            }
        }
    }

    static let probe = #"""
    case "$(uname -s)" in
    Darwin)
      echo 'SOLEIL-DISKS-V1 darwin'
      echo '@@df'; df -kP 2>/dev/null
      echo '@@external'; diskutil list -plist external 2>/dev/null | plutil -convert json -o - - 2>/dev/null || :
      ;;
    Linux)
      echo 'SOLEIL-DISKS-V1 linux'
      echo '@@df'; df -kP 2>/dev/null
      echo '@@root'; findmnt -n -o SOURCE / 2>/dev/null
      echo '@@lsblk'
      lsblk -P -b -p -o NAME,PKNAME,SIZE,TYPE,FSTYPE,LABEL,MOUNTPOINT,RM,HOTPLUG 2>/dev/null ||
        lsblk -P -b -p -o NAME,SIZE,TYPE,FSTYPE,LABEL,MOUNTPOINT,RM 2>/dev/null || :
      ;;
    *) echo 'SOLEIL-DISKS-V1 other'; echo '@@df'; df -kP ;;
    esac
    """#

    public static func list(_ client: SSHConnection) async throws -> [ServerDisk] {
        try parse(try await client.execute(probe, limit: 4 * 1024 * 1024).checkedText())
    }

    public static func change(_ client: SSHConnection, action: String, target: String, confirmed: Bool,
                              authorize: @Sendable () async throws -> Void) async throws -> [ServerDisk] {
        try check(action, target, confirmed)
        let current = try await list(client)
        let script = try command(action: action, target: target, confirmed: confirmed, disks: current)
        try await authorize()
        guard try await client.execute(script).status == 0 else { throw Failure.denied }
        return try await list(client)
    }

    static func safe(_ target: String) -> Bool {
        guard target.utf8.count <= 512, !target.contains("..") else { return false }
        return target.wholeMatch(of: /disk[0-9]+(?:s[0-9]+)*|\/(?:dev|Volumes)\/[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*/) != nil
    }

    private static func check(_ action: String, _ target: String, _ confirmed: Bool) throws {
        guard ["mount", "unmount", "eject"].contains(action), safe(target) else { throw Failure.invalid }
        guard action == "mount" || confirmed else { throw Failure.confirmation }
    }

    static func command(action: String, target: String, confirmed: Bool, disks: [ServerDisk]) throws -> String {
        try check(action, target, confirmed)
        guard disks.contains(where: { disk in
            guard disk.mountPoint != "/", disk.kind != "system" else { return false }
            if action == "mount" { return disk.canMount && disk.device == target && disk.mountPoint == nil }
            return disk.release == .init(action: action, target: target)
        }) else { throw Failure.stale }
        if !target.hasPrefix("/dev/") {
            return "[ \"$(uname -s)\" = Darwin ] && diskutil \(action) '\(target)'"
        }
        return "t='\(target)'\no='\(action)'\n" + #"""
        [ "$(uname -s)" = Linux ] || exit 4
        [ -b "$t" ] || exit 2
        m=$(lsblk -dn -o MOUNTPOINT -- "$t") || exit 2
        [ "$m" != / ] || exit 2
        r=$(findmnt -n -o SOURCE / 2>/dev/null || df -kP / | awk 'NR==2 {print $1}')
        [ -n "$r" ] && [ "$r" != "$t" ] || exit 2
        if [ "$o" = mount ]; then
          [ -z "$m" ] || exit 2
          udisksctl mount --no-user-interaction -b "$t" 2>/dev/null && exit 0
          sudo -n true || exit 7
          d="/mnt/soleil-$(basename -- "$t")"
          sudo -n mkdir -p -- "$d" && [ ! -L "$d" ] || exit 1
          case "$(lsblk -dn -o FSTYPE -- "$t")" in
            vfat|exfat|ntfs|ntfs3) sudo -n mount -o "uid=$(id -u),gid=$(id -g)" -- "$t" "$d" ;;
            *) sudo -n mount -- "$t" "$d" ;;
          esac
        else
          [ -n "$m" ] || exit 2
          udisksctl unmount --no-user-interaction -b "$t" 2>/dev/null || sudo -n umount -- "$t" || exit 1
          if [ "$o" = eject ] && command -v udisksctl >/dev/null; then
            p=$(lsblk -ndp -o PKNAME -- "$t" | head -n 1)
            [ -n "$p" ] || p="$t"
            mounts=$(lsblk -nr -o MOUNTPOINT -- "$p") || exit 2
            echo "$mounts" | grep -q '^/' && exit 2
            udisksctl power-off --no-user-interaction -b "$p"
          fi
        fi
        """#
    }

    private struct Mount {
        let source, path: String
        let size, free: Int
        var network: Bool { source.hasPrefix("//") || source.contains(":/") }
        var name: String { path == "/" ? "系统盘" : (path as NSString).lastPathComponent }
        var device: String? {
            guard source.hasPrefix("/dev/") else { return nil }
            let bare = String(source.dropFirst(5))
            return bare.hasPrefix("disk") && safe(bare) ? bare : source
        }
        var disk: ServerDisk {
            ServerDisk(id: path, name: name, kind: path == "/" ? "system" : network ? "network" : "local",
                       device: device, mountPoint: path, size: size, available: free)
        }
        init?(_ line: String) {
            guard let m = line.wholeMatch(of: /(\S+)\s+([0-9]+)\s+[0-9]+\s+([0-9]+)\s+[0-9]+%\s+(\/.*)/),
                  let kb = Int(m.2), let spare = Int(m.3), kb <= Int.max / 1024, spare <= Int.max / 1024 else { return nil }
            source = String(m.1)
            size = kb * 1024
            free = spare * 1024
            path = String(m.4)
        }
    }

    public static func parse(_ output: String) throws -> [ServerDisk] {
        let lines = output.split(whereSeparator: \.isNewline).map(String.init)
        guard let first = lines.firstIndex(where: { $0.hasPrefix("SOLEIL-DISKS-V1 ") }) else { throw Failure.unreadable }
        var sections: [String: [String]] = [:], key = ""
        for line in lines.dropFirst(first + 1) {
            if line.hasPrefix("@@") { key = String(line.dropFirst(2)) }
            else { sections[key, default: []].append(line) }
        }
        let mounts = (sections["df"] ?? []).compactMap(Mount.init)
        let disks: [ServerDisk]
        switch lines[first] {
        case "SOLEIL-DISKS-V1 linux":
            disks = linux(mounts, rows: sections["lsblk"] ?? [], root: sections["root"]?.first)
        case "SOLEIL-DISKS-V1 darwin":
            disks = mac(mounts, external: (sections["external"] ?? []).joined(separator: "\n"))
        default: disks = mounts.filter { $0.path == "/" }.map(\.disk)
        }
        let order = ["system": 0, "local": 1, "external": 2, "network": 3]
        return disks.sorted { (order[$0.kind] ?? 4, $0.name) < (order[$1.kind] ?? 4, $1.name) }
    }

    private static func pairs(_ line: String) -> [String: String] {
        var row: [String: String] = [:]
        for m in line.matches(of: /([A-Z]+)="([^"]*)"/) {
            var bytes = Array(m.2.utf8)[...], decoded = [UInt8]()
            while !bytes.isEmpty {
                if bytes.starts(with: [92,120]), bytes.count >= 4,
                   let byte = UInt8(String(decoding: bytes.dropFirst(2).prefix(2), as: UTF8.self), radix: 16) {
                    decoded.append(byte)
                    bytes = bytes.dropFirst(4)
                } else { decoded.append(bytes.removeFirst()) }
            }
            row[String(m.1)] = String(decoding: decoded, as: UTF8.self)
        }
        return row
    }

    private static func linux(_ mounts: [Mount], rows: [String], root: String?) -> [ServerDisk] {
        var result: [ServerDisk] = []
        let blocks = rows.map(pairs)
        let excluded = ["", "swap", "LVM2_member", "crypto_LUKS", "linux_raid_member", "zfs_member", "squashfs", "iso9660", "udf"]
        var protected = Set(mounts.filter { $0.path == "/" }.map(\.source))
        if let root { protected.insert(root) }
        for row in blocks where row["MOUNTPOINT"] == "/" { protected.insert(row["NAME"] ?? "") }
        var parents = Set<String>()
        for row in blocks where protected.contains(row["NAME"] ?? "") {
            if let parent = row["PKNAME"], !parent.isEmpty { parents.insert(parent) }
        }
        for row in blocks {
            guard let device = row["NAME"], device.hasPrefix("/dev/"), safe(device),
                  !["loop", "rom"].contains(row["TYPE"] ?? ""), !excluded.contains(row["FSTYPE"] ?? "") else { continue }
            let system = protected.contains(device)
            let mount = system ? "/" : (row["MOUNTPOINT"] ?? "")
            if mount.hasPrefix("/boot") || mount == "/efi" || mount.hasPrefix("/snap/") || mount == "[SWAP]" { continue }
            let external = row["RM"] == "1" || row["HOTPLUG"] == "1"
            let usage = mounts.first { $0.path == mount }
            let label = row["LABEL"] ?? ""
            let name = label.isEmpty ? ((mount.isEmpty ? device : mount) as NSString).lastPathComponent : label
            var disk = ServerDisk(id: device, name: system ? "系统盘" : name,
                                  kind: system ? "system" : external ? "external" : "local", device: device,
                                  mountPoint: mount.isEmpty ? nil : mount, size: usage?.size ?? Int(row["SIZE"] ?? ""),
                                  available: usage?.free, canMount: mount.isEmpty)
            if !mount.isEmpty && !system {
                if external && !parents.contains(row["PKNAME"] ?? "") {
                    disk.release = .init(action: "eject", target: device)
                } else if ["/media/", "/run/media/", "/mnt/soleil-", "/mnt/leordp-"].contains(where: mount.hasPrefix) {
                    disk.release = .init(action: "unmount", target: device)
                }
            }
            result.append(disk)
        }
        let seen = Set(result.compactMap(\.mountPoint))
        for m in mounts where !seen.contains(m.path) && (m.path == "/" || m.network || m.device != nil) {
            if !m.path.hasPrefix("/boot") && m.path != "/efi" && !m.path.hasPrefix("/snap/") { result.append(m.disk) }
        }
        return result
    }

    private static func mac(_ mounts: [Mount], external: String) -> [ServerDisk] {
        let document = try? JSONDecoder().decode(RPCValue.self, from: Data(external.utf8))
        var physical: [String: String] = [:], volumes: [String: RPCValue] = [:]
        func whole(_ id: String) -> String { String(id.prefix(4)) + id.dropFirst(4).prefix(while: \.isNumber) }
        func disk(_ id: String) -> String { physical[whole(id)] ?? whole(id) }
        let hidden = ["EFI", "Recovery", "Preboot", "VM", "Update", "xART", "xarts", "Hardware", "iSCPreboot"]
        let excluded = ["EFI", "Apple_APFS", "Apple_Boot", "Apple_APFS_Recovery", "Apple_APFS_ISC", "Apple_CoreStorage",
                        "Microsoft Reserved", "Apple_partition_map", "Apple_Free", "GUID_partition_scheme",
                        "FDisk_partition_scheme", "Apple_APFS_Container"]
        for item in document?["AllDisksAndPartitions"].array ?? [] {
            guard let id = item["DeviceIdentifier"].string, safe(id) else { continue }
            if let store = item["APFSPhysicalStores"].array?.first?["DeviceIdentifier"].string, safe(store) {
                physical[id] = whole(store)
            }
            if item["OSInternal"].bool == true { continue }
            let parts = item["Partitions"].array ?? []
            let apfs = item["APFSVolumes"].array ?? []
            for v in parts + apfs + [item] {
                if let key = v["DeviceIdentifier"].string, safe(key), v["OSInternal"].bool != true { volumes[key] = v }
            }
        }
        guard let root = mounts.first(where: { $0.path == "/" })?.device else { return mounts.map(\.disk) }
        var result: [ServerDisk] = []
        for m in mounts where m.path == "/" || (m.path.hasPrefix("/Volumes/") && !hidden.contains(m.name)) {
            var row = m.disk
            if m.path != "/" {
                if m.network, safe(m.path) { row.release = .init(action: "unmount", target: m.path) }
                else if let id = m.device, safe(id), id.hasPrefix("disk") {
                    if disk(id) == disk(root) { continue }
                    if volumes[id]?["MountPoint"].string == m.path {
                        row = .init(id: m.path, name: m.name, kind: "external", device: id, mountPoint: m.path,
                                    size: m.size, available: m.free, release: .init(action: "eject", target: disk(id)))
                    } else { row.release = .init(action: "unmount", target: id) }
                }
            }
            result.append(row)
        }
        for (id, volume) in volumes where volume["MountPoint"].string == nil && disk(id) != disk(root) {
            guard let name = volume["VolumeName"].string, !name.isEmpty, !hidden.contains(name),
                  !excluded.contains(volume["Content"].string ?? ""), !result.contains(where: { $0.device == id }) else { continue }
            result.append(.init(id: id, name: name, kind: "external", device: id, mountPoint: nil,
                                size: volume["Size"].int, available: nil, canMount: true))
        }
        for i in result.indices where result[i].release?.action == "eject" {
            let others = result.filter { $0.id != result[i].id && $0.release == result[i].release }.map(\.name)
            result[i].alsoEjects = others
        }
        return result
    }
}
