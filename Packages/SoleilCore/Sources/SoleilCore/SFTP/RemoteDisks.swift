import Foundation

/// A disk or volume of the file browser's server: mounted ones to open, unmounted ones to mount,
/// external ones to eject.
public struct RemoteDisk: Identifiable, Hashable, Sendable {
    public enum Kind: Sendable {
        case system, local, external, network
    }

    /// What 推出 does: eject a whole external disk (all its volumes) or unmount one volume.
    public enum Release: Hashable, Sendable {
        case eject(String)
        case unmount(String)
    }

    public var id: String
    public var name: String
    /// `disk9s1` (macOS), `/dev/sdb1` (Linux), `D:` (Windows).
    public var device: String?
    /// Where it is mounted, as the SFTP browser opens it; nil while unmounted.
    public var mountPoint: String?
    public var size: Int64?
    public var available: Int64?
    public var kind: Kind
    /// Unmounted and mountable from here.
    public var canMount = false
    public var release: Release?
    /// Other volumes an eject takes along (same physical disk).
    public var alsoEjects: [String] = []

    public init(id: String, name: String, device: String? = nil, mountPoint: String? = nil,
                size: Int64? = nil, available: Int64? = nil, kind: Kind) {
        self.id = id
        self.name = name
        self.device = device
        self.mountPoint = mountPoint
        self.size = size
        self.available = available
        self.kind = kind
    }
}

/// Lists, mounts and ejects the server's disks (`diskutil` on macOS; `lsblk`, `udisksctl` or
/// `sudo -n mount` on Linux; Windows drives are listed only). The scripts take values on stdin
/// and contain no single quotes or backslashes (fish reads POSIX scripts inside single quotes).
public enum RemoteDisks {
    public static let marker = "SOLEIL-DISKS-V1"

    public static let listScript = RemoteScript.posix(#"""
    case "$(uname -s)" in
    Darwin)
      echo "SOLEIL-DISKS-V1 darwin"
      echo "@@df"
      df -kP 2>/dev/null
      echo "@@external"
      diskutil list -plist external 2>/dev/null
      ;;
    Linux)
      echo "SOLEIL-DISKS-V1 linux"
      echo "@@df"
      df -kP 2>/dev/null
      echo "@@lsblk"
      lsblk -P -b -p -o NAME,PKNAME,SIZE,TYPE,FSTYPE,LABEL,MOUNTPOINT,RM,HOTPLUG 2>/dev/null || lsblk -P -b -p -o NAME,SIZE,TYPE,FSTYPE,LABEL,MOUNTPOINT,RM 2>/dev/null
      ;;
    *)
      echo "SOLEIL-DISKS-V1 other"
      echo "@@df"
      df -kP 2>/dev/null
      ;;
    esac
    """#)

    public static let listWindows = RemoteScript.powershell(RemoteScript.powershellPreamble + #"""
    'SOLEIL-DISKS-V1 windows'
    Get-CimInstance Win32_LogicalDisk | ForEach-Object {
      'SOLEIL-DRIVE' + "`t" + $_.DeviceID + "`t" + $_.DriveType + "`t" + $_.Size + "`t" + $_.FreeSpace + "`t" + $_.VolumeName
    }
    """#)

    public enum Action: String, Sendable {
        case mount, unmount, eject
    }

    /// stdin: the action, then the target (a disk identifier, a device or a /Volumes mount point).
    /// Exit 2: refused, 7: the server does not allow it over SSH (Linux without udisks rights or
    /// passwordless sudo), 4: not supported here.
    public static let actionScript = RemoteScript.posix(#"""
    IFS= read -r o || exit 2
    IFS= read -r t || exit 2
    case "$o" in mount|unmount|eject) ;; *) exit 2 ;; esac
    case "$t" in ""|-*) exit 2 ;; esac
    case "$(uname -s)" in
    Darwin)
      case "$o" in
      mount) diskutil mount "$t" ;;
      unmount) diskutil unmount "$t" ;;
      eject) diskutil eject "$t" ;;
      esac
      ;;
    Linux)
      case "$t" in /dev/*) ;; *) exit 2 ;; esac
      m=$(lsblk -n -o MOUNTPOINT -- "$t" 2>/dev/null | head -n 1)
      [ "$m" = "/" ] && exit 2
      u=0
      command -v udisksctl >/dev/null 2>&1 && u=1
      case "$o" in
      mount)
        if [ "$u" = 1 ] && udisksctl mount --no-user-interaction -b "$t"; then exit 0; fi
        sudo -n true 2>/dev/null || exit 7
        d="/mnt/soleil-$(basename -- "$t")"
        sudo -n mkdir -p -- "$d" || exit 1
        case "$(lsblk -n -o FSTYPE -- "$t" 2>/dev/null | head -n 1)" in
        vfat|exfat|ntfs|ntfs3) sudo -n mount -o "uid=$(id -u),gid=$(id -g)" -- "$t" "$d" ;;
        *) sudo -n mount -- "$t" "$d" ;;
        esac
        ;;
      unmount|eject)
        if [ "$u" = 1 ] && udisksctl unmount --no-user-interaction -b "$t"; then :; else
          sudo -n true 2>/dev/null || exit 7
          sudo -n umount -- "$t" || exit 1
        fi
        if [ "$o" = eject ] && [ "$u" = 1 ]; then
          p=$(lsblk -n -p -o PKNAME -- "$t" 2>/dev/null | head -n 1)
          udisksctl power-off --no-user-interaction -b "${p:-$t}" >/dev/null 2>&1
        fi
        exit 0
        ;;
      esac
      ;;
    *) exit 4 ;;
    esac
    """#)

    /// A target the action script may get: one line, no option, and the shape of its system.
    public static func isSafeTarget(_ target: String) -> Bool {
        guard !target.isEmpty, !target.hasPrefix("-"), !target.contains(where: \.isNewline) else { return false }
        if target.range(of: #"^disk[0-9]+(s[0-9]+)*$"#, options: .regularExpression) != nil { return true }
        if target.hasPrefix("/Volumes/"), !target.contains("/../") { return true }
        return target.range(of: #"^/dev/[A-Za-z0-9._/-]+$"#, options: .regularExpression) != nil
            && !target.contains("..")
    }

    /// The disks in the list script's output, system disk first; nil when it is not that output.
    public static func parse(_ text: String) -> [RemoteDisk]? {
        let lines = text.components(separatedBy: "\n")
        guard let head = lines.firstIndex(where: { $0.hasPrefix(marker + " ") }) else { return nil }
        let system = lines[head].dropFirst(marker.count + 1).trimmingCharacters(in: .whitespacesAndNewlines)
        var sections: [String: [String]] = [:]
        var current = ""
        for line in lines[(head + 1)...] {
            if line.hasPrefix("@@") {
                current = String(line.dropFirst(2)).trimmingCharacters(in: .whitespaces)
                continue
            }
            sections[current, default: []].append(line)
        }
        let disks: [RemoteDisk]
        switch system {
        case "darwin":
            disks = darwin(df: sections["df"] ?? [], external: (sections["external"] ?? []).joined(separator: "\n"))
        case "linux":
            disks = linux(df: sections["df"] ?? [], lsblk: sections["lsblk"] ?? [])
        case "windows":
            disks = windows(sections[""] ?? [])
        default:
            disks = DiskFree.parse(sections["df"] ?? []).filter { $0.mountPoint == "/" }.map {
                RemoteDisk(id: "/", name: "系统盘", mountPoint: "/", size: $0.size, available: $0.available, kind: .system)
            }
        }
        return disks.sorted { lhs, rhs in
            let order: [RemoteDisk.Kind] = [.system, .local, .external, .network]
            let l = order.firstIndex(of: lhs.kind) ?? 0, r = order.firstIndex(of: rhs.kind) ?? 0
            if l != r { return l < r }
            return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
        }
    }

    // MARK: macOS

    private static let hiddenNames: Set<String> = ["EFI", "Recovery", "Preboot", "VM", "Update", "xART", "xarts",
                                                   "Hardware", "iSCPreboot"]
    private static let hiddenContents: Set<String> = ["EFI", "Apple_APFS", "Apple_Boot", "Apple_APFS_Recovery",
                                                      "Apple_APFS_ISC", "Apple_CoreStorage", "Microsoft Reserved",
                                                      "Apple_partition_map", "Apple_Free", "GUID_partition_scheme",
                                                      "FDisk_partition_scheme", "Apple_APFS_Container"]

    /// `disk9s1` → `disk9`.
    static func wholeDisk(_ device: String) -> String {
        guard let range = device.range(of: #"^disk[0-9]+"#, options: .regularExpression) else { return device }
        return String(device[range])
    }

    static func darwin(df: [String], external: String) -> [RemoteDisk] {
        struct Volume {
            let device: String
            let name: String
            let mountPoint: String?
            let size: Int64?
            let content: String
            let osInternal: Bool
        }
        var volumes: [Volume] = []
        /// Synthesized APFS container → the physical whole disk under it.
        var physical: [String: String] = [:]
        if let start = external.range(of: "<?xml"),
           let data = String(external[start.lowerBound...]).data(using: .utf8),
           let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
           let all = plist["AllDisksAndPartitions"] as? [[String: Any]] {
            for whole in all {
                guard let id = whole["DeviceIdentifier"] as? String else { continue }
                if let stores = whole["APFSPhysicalStores"] as? [[String: Any]],
                   let store = stores.first?["DeviceIdentifier"] as? String {
                    physical[id] = wholeDisk(store)
                }
                let wholeInternal = whole["OSInternal"] as? Bool ?? false
                var entries = (whole["Partitions"] as? [[String: Any]] ?? []) + (whole["APFSVolumes"] as? [[String: Any]] ?? [])
                if whole["VolumeName"] != nil || whole["MountPoint"] != nil { entries.append(whole) }
                for entry in entries {
                    guard let device = entry["DeviceIdentifier"] as? String else { continue }
                    volumes.append(Volume(device: device, name: entry["VolumeName"] as? String ?? "",
                                          mountPoint: entry["MountPoint"] as? String,
                                          size: (entry["Size"] as? NSNumber)?.int64Value,
                                          content: entry["Content"] as? String ?? "",
                                          osInternal: wholeInternal || (entry["OSInternal"] as? Bool ?? false)))
                }
            }
        }
        func physicalDisk(_ device: String) -> String {
            let whole = wholeDisk(device)
            return physical[whole] ?? whole
        }
        let mounts = DiskFree.parse(df)
        let rootDevice = mounts.first { $0.mountPoint == "/" }?.device
        let systemDisk = rootDevice.map(physicalDisk)
        let externalByMount = Dictionary(volumes.compactMap { v in v.mountPoint.map { ($0, v) } },
                                         uniquingKeysWith: { first, _ in first })
        var disks: [RemoteDisk] = []
        var seen = Set<String>()
        for mount in mounts where mount.mountPoint == "/" || mount.mountPoint.hasPrefix("/Volumes/") {
            let name = (mount.mountPoint as NSString).lastPathComponent
            if mount.mountPoint != "/", hiddenNames.contains(name) { continue }
            let device = mount.device
            var disk = RemoteDisk(id: mount.mountPoint, name: mount.mountPoint == "/" ? "系统盘" : name,
                                  device: device, mountPoint: mount.mountPoint,
                                  size: mount.size, available: mount.available, kind: .local)
            if mount.mountPoint == "/" {
                disk.kind = .system
            } else if mount.isNetwork {
                disk.kind = .network
                disk.release = .unmount(mount.mountPoint)
            } else if let device, physicalDisk(device) == systemDisk {
                // On the disk the system runs from (a Mac started from an external disk).
                continue
            } else if let device, let volume = externalByMount[mount.mountPoint], !volume.osInternal {
                disk.kind = .external
                disk.release = .eject(physicalDisk(device))
            } else if let device {
                disk.release = .unmount(device)
            }
            if let device { seen.insert(device) }
            disks.append(disk)
        }
        // External volumes that are not mounted.
        for volume in volumes where volume.mountPoint == nil && !volume.osInternal && !volume.name.isEmpty {
            guard !seen.contains(volume.device), !hiddenNames.contains(volume.name),
                  !hiddenContents.contains(volume.content), physicalDisk(volume.device) != systemDisk,
                  volume.device.range(of: #"^disk[0-9]+s[0-9]+s[0-9]+$"#, options: .regularExpression) == nil
            else { continue }
            var disk = RemoteDisk(id: volume.device, name: volume.name, device: volume.device,
                                  size: volume.size, kind: .external)
            disk.canMount = true
            disks.append(disk)
        }
        // What an eject takes along.
        for index in disks.indices {
            guard case .eject(let whole)? = disks[index].release else { continue }
            disks[index].alsoEjects = disks.filter { other in
                other.id != disks[index].id && { if case .eject(whole)? = other.release { true } else { false } }()
            }.map(\.name)
        }
        return disks
    }

    // MARK: Linux

    private static let hiddenFilesystems: Set<String> = ["", "swap", "LVM2_member", "crypto_LUKS", "linux_raid_member",
                                                         "zfs_member", "squashfs", "iso9660", "udf"]

    static func linux(df: [String], lsblk: [String]) -> [RemoteDisk] {
        let mounts = DiskFree.parse(df)
        let byMount = Dictionary(mounts.map { ($0.mountPoint, $0) }, uniquingKeysWith: { first, _ in first })
        var disks: [RemoteDisk] = []
        var mountedHere = Set<String>()
        for line in lsblk {
            let row = lsblkPairs(line)
            guard let device = row["NAME"], device.hasPrefix("/dev/") else { continue }
            let type = row["TYPE"] ?? ""
            let fs = row["FSTYPE"] ?? ""
            guard !["loop", "rom"].contains(type), !hiddenFilesystems.contains(fs) else { continue }
            let mount = row["MOUNTPOINT"].flatMap { $0.isEmpty ? nil : $0 }
            if let mount, mount == "[SWAP]" || mount.hasPrefix("/boot") || mount == "/efi" || mount.hasPrefix("/snap/") {
                continue
            }
            let removable = row["RM"] == "1" || row["HOTPLUG"] == "1"
            let label = row["LABEL"] ?? ""
            let name = mount == "/" ? "系统盘"
                : !label.isEmpty ? label
                : mount.map { ($0 as NSString).lastPathComponent } ?? (device as NSString).lastPathComponent
            let free = mount.flatMap { byMount[$0] }
            var disk = RemoteDisk(id: device, name: name, device: device, mountPoint: mount,
                                  size: free?.size ?? row["SIZE"].flatMap { Int64($0) },
                                  available: free?.available,
                                  kind: mount == "/" ? .system : removable ? .external : .local)
            if let mount {
                mountedHere.insert(mount)
                if mount != "/" {
                    if removable {
                        disk.release = .eject(device)
                    } else if mount.hasPrefix("/media/") || mount.hasPrefix("/run/media/") || mount.hasPrefix("/mnt/soleil-") {
                        // An internal disk mounted the way this window mounts disks; other mounts of a
                        // shared server stay as they are.
                        disk.release = .unmount(device)
                    }
                }
            } else {
                disk.canMount = true
            }
            disks.append(disk)
        }
        // Network shares (NFS, SMB, sshfs): listed to open, never unmounted from here.
        for mount in mounts where mount.isNetwork && !mountedHere.contains(mount.mountPoint) {
            disks.append(RemoteDisk(id: mount.mountPoint, name: (mount.mountPoint as NSString).lastPathComponent,
                                    mountPoint: mount.mountPoint, size: mount.size, available: mount.available,
                                    kind: .network))
        }
        return disks
    }

    /// `NAME="/dev/sda1" LABEL="My\x20Disk"` → keys and decoded values.
    static func lsblkPairs(_ line: String) -> [String: String] {
        var result: [String: String] = [:]
        let chars = Array(line)
        var i = 0
        while i < chars.count {
            while i < chars.count, chars[i] == " " { i += 1 }
            var key = ""
            while i < chars.count, chars[i] != "=" { key.append(chars[i]); i += 1 }
            guard i + 1 < chars.count, chars[i + 1] == "\"" else { break }
            i += 2
            var bytes: [UInt8] = []
            while i < chars.count, chars[i] != "\"" {
                if chars[i] == "\\", i + 3 < chars.count, chars[i + 1] == "x",
                   let byte = UInt8(String(chars[(i + 2)...(i + 3)]), radix: 16) {
                    bytes.append(byte)
                    i += 4
                } else {
                    bytes.append(contentsOf: Array(String(chars[i]).utf8))
                    i += 1
                }
            }
            i += 1
            result[key] = String(decoding: bytes, as: UTF8.self)
        }
        return result
    }

    // MARK: Windows

    static func windows(_ lines: [String]) -> [RemoteDisk] {
        lines.compactMap { line in
            let parts = line.trimmingCharacters(in: .whitespacesAndNewlines)
                .split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            guard parts.count >= 5, parts[0] == "SOLEIL-DRIVE",
                  parts[1].range(of: #"^[A-Za-z]:$"#, options: .regularExpression) != nil else { return nil }
            let type = Int(parts[2]) ?? 0
            guard [2, 3, 4].contains(type) else { return nil }
            let label = parts.count > 5 ? parts[5] : ""
            let system = parts[1].uppercased() == "C:"
            return RemoteDisk(id: parts[1], name: label.isEmpty ? parts[1] : "\(label) (\(parts[1]))", device: parts[1],
                              mountPoint: "/\(parts[1].uppercased())/", size: Int64(parts[3]), available: Int64(parts[4]),
                              kind: system ? .system : type == 2 ? .external : type == 4 ? .network : .local)
        }
    }
}

/// One `df -kP` row.
struct DiskFree {
    let filesystem: String
    let size: Int64
    let available: Int64
    let mountPoint: String

    /// `/dev/disk9s1` → `disk9s1`, `/dev/sdb1` stays; nil for other filesystems.
    var device: String? {
        guard filesystem.hasPrefix("/dev/") else { return nil }
        let name = String(filesystem.dropFirst(5))
        return name.hasPrefix("disk") ? name : filesystem
    }

    var isNetwork: Bool { filesystem.hasPrefix("//") || filesystem.contains(":/") }

    static func parse(_ lines: [String]) -> [DiskFree] {
        lines.compactMap { line in
            // The mount point (and only it) may hold spaces: the fields before it are five.
            let fields = line.split(separator: " ", omittingEmptySubsequences: true)
            guard fields.count >= 6, let blocks = Int64(fields[1]), let free = Int64(fields[3]),
                  fields[4].hasSuffix("%") else { return nil }
            guard let percent = line.range(of: String(fields[4]) + " ") else { return nil }
            let mount = line[percent.upperBound...].trimmingCharacters(in: .whitespaces)
            guard mount.hasPrefix("/") else { return nil }
            return DiskFree(filesystem: String(fields[0]), size: blocks * 1024, available: free * 1024, mountPoint: mount)
        }
    }
}
