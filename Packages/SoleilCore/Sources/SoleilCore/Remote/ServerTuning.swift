import Foundation

/// Server-side picture settings. Windows registry values and ProRDP's own preferences
/// Read, back up, change, and restore.
///
/// Sources, checked 2026-11-28:
/// - `DWMFRAMEINTERVAL`: Microsoft Learn, "Frame rate is limited to 30 FPS in Windows-based remote
///   sessions" (KB 2885213): DWORD under `…\Terminal Server\WinStations`, decimal 15 = 60 frames;
///   restart the computer.
/// - `AVC444ModePreferred`, `AVCHardwareEncodePreferred`, `bEnumerateHWBeforeSW`: Microsoft Learn,
///   "Policy CSP - ADMX_TerminalServer" (TS_SERVER_AVC444_MODE_PREFERRED,
///   TS_SERVER_AVC_HW_ENCODE_PREFERRED, TS_DX_USE_FULL_HWGPU) gives the key
///   `SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services` and the value names; the
///   TerminalServer.admx mapping gives enabled = 1, disabled = 0. Microsoft does not state when
///   they apply, so the app says "new sessions; restart if nothing changes".
/// - ProRDP: the bundled CLI help lists --fps, --transport, --workload and --hidpi. ProRDP
///   beta.6 registers frameRate as an integer and transportMode, workload and hiDPI as strings
///   in its bundle preferences. The CLI help documents bitrate units and its default, but no
///   choices or limits for bitrateMbps.
public enum ServerTuning {
    public enum Target: String, Codable, Sendable {
        case windows, proRDP
    }

    public enum Selection: Hashable, Sendable {
        case defaultValue
        case value(String)

        var rawValue: String? {
            if case .value(let raw) = self { return raw }
            return nil
        }

        init(_ rawValue: String?) {
            self = rawValue.map(Self.value) ?? .defaultValue
        }
    }

    public struct Choice: Hashable, Sendable, Identifiable {
        public let id: Selection
        public let title: String

        fileprivate init(_ rawValue: String?, _ title: String) {
            id = Selection(rawValue)
            self.title = title
        }
    }

    public struct Item: Hashable, Sendable, Identifiable {
        /// The registry value name or preferences key.
        public let id: String
        public let title: String
        public let purpose: String
        public let choices: [Choice]
        public let effect: String
        /// Windows only. ProRDP stores enum settings as strings.
        let registryPath: String
        fileprivate let storesText: Bool

        public func label(for selection: Selection) -> String {
            if let choice = choices.first(where: { $0.id == selection }) { return choice.title }
            if let raw = selection.rawValue, let number = Int(raw) { return "其他值（\(number)）" }
            return "其他值"
        }

        fileprivate func canRestore(_ raw: String) -> Bool {
            if storesText {
                return !raw.isEmpty && raw.count <= 64 && raw.first != "-" &&
                    raw.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0)
                        || (97...122).contains($0) || "-._".utf8.contains($0) }
            }
            guard let value = Int(raw) else { return false }
            return registryPath.isEmpty ? (0...Int(Int32.max)).contains(value)
                : (Int(Int32.min)...Int(UInt32.max)).contains(value)
        }
    }

    static let winStations = #"HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations"#
    static let policyKey = #"HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services"#
    static let policyEffect = "下次连接后生效，必要时重启远程电脑"
    static let proRDPEffect = "重启 ProRDP 后生效，会断开当前会话"

    private static let policyChoices: [Choice] = [
        Choice("1", "开（推荐）"), Choice("0", "关"), Choice(nil, "Windows 默认"),
    ]

    public static let windowsItems: [Item] = [
        Item(id: "DWMFRAMEINTERVAL", title: "帧率上限", purpose: "60 fps 让移动和滚动更流畅。",
             choices: [Choice(nil, "Windows 默认（30 fps）"), Choice("15", "60 fps（推荐）")],
             effect: "重启远程电脑后生效", registryPath: winStations, storesText: false),
        Item(id: "AVC444ModePreferred", title: "优先使用 AVC444", purpose: "双方支持时，让彩色文字更清晰。",
             choices: policyChoices, effect: policyEffect, registryPath: policyKey, storesText: false),
        Item(id: "AVCHardwareEncodePreferred", title: "优先硬件编码", purpose: "使用显卡编码，减少远程电脑的处理器占用。",
             choices: policyChoices, effect: policyEffect, registryPath: policyKey, storesText: false),
        Item(id: "bEnumerateHWBeforeSW", title: "会话使用显卡", purpose: "用远程电脑的显卡渲染会话画面。",
             choices: policyChoices, effect: policyEffect, registryPath: policyKey, storesText: false),
    ]

    public static let proRDPItems: [Item] = [
        Item(id: "frameRate", title: "目标帧率", purpose: "帧率越高，画面越流畅，编码开销也越大。",
             choices: [Choice("30", "30 fps"), Choice("60", "60 fps（推荐）"), Choice(nil, "默认")],
             effect: proRDPEffect, registryPath: "", storesText: false),
        Item(id: "transportMode", title: "传输方式", purpose: "选择连接使用 TCP 或 UDP 的方式。",
             choices: [Choice("auto", "自动"), Choice("performance", "优先 UDP"),
                       Choice("reliability", "优先 TCP"), Choice("tcp-only", "仅 TCP"), Choice(nil, "默认")],
             effect: proRDPEffect, registryPath: "", storesText: true),
        Item(id: "workload", title: "画面与声音优先", purpose: "带宽不足时，选择优先保持画面流畅或声音同步。",
             choices: [Choice("video", "画面流畅"), Choice("productivity", "声音同步"), Choice(nil, "默认")],
             effect: proRDPEffect, registryPath: "", storesText: true),
        Item(id: "hiDPI", title: "清晰度", purpose: "调整文字清晰度和桌面可用空间。",
             choices: [Choice("auto", "自动"), Choice("on", "2×"), Choice("large", "1.75×"),
                       Choice("balanced", "1.5×"), Choice("more-space", "1.25×"), Choice("off", "1×"), Choice(nil, "默认")],
             effect: proRDPEffect, registryPath: "", storesText: true),
    ]

    public static let proRDPInfoKeys = ["bitrateMbps"]

    public static func items(for target: Target) -> [Item] {
        target == .windows ? windowsItems : proRDPItems
    }

    // MARK: Reading

    public struct Reading: Equatable, Sendable {
        public var target: Target
        /// Windows: the SSH account is an administrator. ProRDP: always true.
        public var isAdministrator: Bool
        /// Raw values by item id; a missing id is not set.
        public var values: [String: String]
        /// ProRDP's preferences domain.
        public var domain: String?
        public var policyKeyExists: Bool
        /// ProRDP settings displayed for reference.
        public var info: [String: String]

        public func selection(for item: Item) -> Selection { Selection(values[item.id]) }
        public func canChange(_ item: Item) -> Bool {
            values[item.id].map(item.canRestore) ?? true
        }
    }

    public struct Change: Equatable, Identifiable, Sendable {
        public let item: Item
        public let previous: Selection
        public let selection: Selection

        public var id: String { item.id }
        public var value: String? { selection.rawValue }
    }

    public static func changes(for reading: Reading, selections: [String: Selection]) -> [Change] {
        items(for: reading.target).compactMap { item in
            let previous = reading.selection(for: item)
            guard let choice = selections[item.id], previous != choice, reading.canChange(item),
                  item.choices.contains(where: { $0.id == choice }) else { return nil }
            return Change(item: item, previous: previous, selection: choice)
        }
    }

    public static func parseReading(_ text: String, target: Target) -> Reading? {
        let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        guard let start = lines.firstIndex(of: "SOLEIL-TUNE-V1") else { return nil }
        var reading = Reading(target: target, isAdministrator: target == .proRDP, values: [:], domain: nil,
                              policyKeyExists: false, info: [:])
        let known = Set(items(for: target).map(\.id))
        for line in lines.dropFirst(start + 1) {
            let fields = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            switch fields.first ?? "" {
            case "admin" where fields.count >= 2: reading.isAdministrator = fields[1] == "1" || target == .proRDP
            case "policy-key" where fields.count >= 2: reading.policyKeyExists = fields[1] == "1"
            case "domain" where fields.count >= 2 && fields[1] != "-": reading.domain = fields[1]
            case "value" where fields.count >= 3, "pref" where fields.count >= 3:
                let value = fields[2...].joined(separator: "\t")
                guard value != "-" else { continue }
                if known.contains(fields[1]) {
                    reading.values[fields[1]] = value
                } else if proRDPInfoKeys.contains(fields[1]) {
                    reading.info[fields[1]] = value
                }
            default:
                continue
            }
        }
        if target == .proRDP, reading.domain == nil { return nil }
        return reading
    }

    // MARK: Backup

    public struct Backup: Codable, Equatable, Sendable {
        public var target: Target
        /// `SSHTunnelOptions.summary` of the server it was taken on.
        public var server: String
        public var domain: String?
        public var savedAt: Date
        /// The value before Soleil changed it; nil when it did not exist.
        public var original: [String: String?]
        /// Soleil created the policy key; restoring removes it again when it is empty.
        public var createdPolicyKey: Bool

        public init(target: Target, server: String, domain: String?, savedAt: Date = Date(),
                    original: [String: String?], createdPolicyKey: Bool) {
            self.target = target
            self.server = server
            self.domain = domain
            self.savedAt = savedAt
            self.original = original
            self.createdPolicyKey = createdPolicyKey
        }

        private enum CodingKeys: CodingKey {
            case target, server, domain, savedAt, original, createdPolicyKey
        }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            target = try container.decode(Target.self, forKey: .target)
            server = try container.decode(String.self, forKey: .server)
            domain = try container.decodeIfPresent(String.self, forKey: .domain)
            savedAt = try container.decode(Date.self, forKey: .savedAt)
            createdPolicyKey = try container.decode(Bool.self, forKey: .createdPolicyKey)
            if let values = try? container.decode([String: String?].self, forKey: .original) {
                original = values
            } else {
                // Existing backups stored all previous values as integers.
                original = try container.decode([String: Int?].self, forKey: .original)
                    .mapValues { $0.map(String.init) }
            }
        }

        public func applies(to reading: Reading) -> Bool {
            target == reading.target && domain == reading.domain
        }

        /// The values before any change: a second change keeps what the first one recorded.
        public func adding(_ other: Backup) -> Backup {
            var merged = self
            for (key, value) in other.original where merged.original.index(forKey: key) == nil {
                merged.original[key] = value
            }
            merged.createdPolicyKey = createdPolicyKey || other.createdPolicyKey
            return merged
        }
    }

    public static func saveBackup(for changes: [Change], reading: Reading, server: String,
                                  previous: Backup?, store: RemoteHostStore, profileID: UUID) throws -> Backup {
        var original: [String: String?] = [:]
        for change in changes { original[change.id] = .some(reading.values[change.id]) }
        let createsPolicy = !reading.policyKeyExists && changes.contains {
            $0.item.registryPath == policyKey && $0.value != nil
        }
        let backup = Backup(target: reading.target, server: server, domain: reading.domain, original: original,
                            createdPolicyKey: createsPolicy)
        let merged = previous?.adding(backup) ?? backup
        try store.save(merged, for: profileID)
        return merged
    }

    // MARK: Scripts

    public static let windowsRead = RemoteScript.powershell(#"""
    $ErrorActionPreference = 'SilentlyContinue'
    'SOLEIL-TUNE-V1'
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    "admin`t" + [int]$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    "policy-key`t" + [int](Test-Path -LiteralPath 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services')
    function Show($path, $name) {
      $key = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
      if (!$key -or $key.GetValueNames() -notcontains $name) { "value`t$name`t-" }
      elseif ($key.GetValueKind($name) -ne 'DWord') { "value`t$name`tunsupported" }
      else { "value`t$name`t" + [string]$key.GetValue($name) }
    }
    Show 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations' 'DWMFRAMEINTERVAL'
    Show 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' 'AVC444ModePreferred'
    Show 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' 'AVCHardwareEncodePreferred'
    Show 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' 'bEnumerateHWBeforeSW'
    """#)

    /// Sets (or, for nil, deletes) each value. Paths and names come from the fixed table and
    /// values are checked integers, so nothing from outside reaches the script text.
    public static func windowsWrite(_ changes: [(item: Item, value: String?)], removeEmptyPolicyKey: Bool = false)
        -> RemoteScript? {
        var body = ""
        for change in changes {
            guard windowsItems.contains(change.item) else { return nil }
            if let value = change.value {
                guard change.item.canRestore(value), let number = Int(value) else { return nil }
                let dword = Int32(truncatingIfNeeded: number)
                body += "  Set-Tune '\(change.item.registryPath)' '\(change.item.id)' \(dword)\n"
            } else {
                body += "  Clear-Tune '\(change.item.registryPath)' '\(change.item.id)'\n"
            }
        }
        if removeEmptyPolicyKey { body += "  Remove-EmptyKey '\(policyKey)'\n" }
        guard !body.isEmpty else { return nil }
        return .powershell(#"""
        $ErrorActionPreference = 'Stop'
        $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
        if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'SOLEIL-TUNE needs-admin'; exit 0 }
        function Set-Tune($path, $name, $value) {
          # New-Item -Force on an existing key would empty it, so only for a missing one.
          if (-not (Test-Path -LiteralPath $path)) { New-Item -Path $path -Force | Out-Null }
          New-ItemProperty -LiteralPath $path -Name $name -PropertyType DWord -Value $value -Force | Out-Null
        }
        function Clear-Tune($path, $name) {
          if (Test-Path -LiteralPath $path) {
            $key = Get-Item -LiteralPath $path
            if ($key.GetValueNames() -contains $name) { Remove-ItemProperty -LiteralPath $path -Name $name }
          }
        }
        function Remove-EmptyKey($path) {
          $key = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
          if ($key -and $key.ValueCount -eq 0 -and $key.SubKeyCount -eq 0) { Remove-Item -LiteralPath $path }
        }
        try {
        """# + "\n" + body + #"""
          'SOLEIL-TUNE written'
        } catch {
          'SOLEIL-TUNE failed ' + $_.Exception.Message
        }
        """#)
    }

    /// stdin: the process name. Finds the running app's bundle identifier, which names its
    /// preferences domain (two ProRDP builds keep separate settings).
    public static func proRDPRead(processName: String) -> (RemoteScript, Data) {
        (.posix(#"""
        export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
        IFS= read -r name || true
        case $name in ''|*[!A-Za-z0-9._-]*) name=ProRDP ;; esac
        echo SOLEIL-TUNE-V1
        domain=
        pid=$(pgrep -x "$name" | head -n 1)
        if [ -n "$pid" ]; then
          exe=$(ps -o comm= -p "$pid")
          app=${exe%%.app/Contents/MacOS/*}
          [ "$app" != "$exe" ] && domain=$(defaults read "$app.app/Contents/Info" CFBundleIdentifier 2>/dev/null)
        fi
        [ -n "$domain" ] || domain=com.prordp.prordp
        case $domain in *[!A-Za-z0-9.-]*) printf 'domain\t-\n'; exit 0 ;; esac
        printf 'domain\t%s\n' "$domain"
        for key in frameRate bitrateMbps transportMode workload hiDPI; do
          if value=$(defaults read "$domain" "$key" 2>/dev/null); then
            printf 'pref\t%s\t%s\n' "$key" "$value"
          else
            printf 'pref\t%s\t-\n' "$key"
          fi
        done

        """#), Data((processName + "\n").utf8))
    }

    /// stdin: the domain, then known preferences keys and validated values. A dash deletes a value.
    public static func proRDPWrite(domain: String, changes: [(item: Item, value: String?)]) -> (RemoteScript, Data)? {
        guard isSafeDomain(domain), !changes.isEmpty else { return nil }
        var input = domain + "\n"
        for change in changes {
            guard proRDPItems.contains(change.item) else { return nil }
            if let value = change.value {
                guard change.item.canRestore(value) else { return nil }
                input += "\(change.item.id)\t\(value)\n"
            } else {
                input += "\(change.item.id)\t-\n"
            }
        }
        return (.posix(#"""
        export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
        IFS= read -r domain || true
        case $domain in ''|*[!A-Za-z0-9.-]*) echo "SOLEIL-TUNE failed bad-domain"; exit 3 ;; esac
        tab=$(printf '\t')
        while IFS="$tab" read -r key value; do
          case $key in
            frameRate) type=-int ;;
            transportMode|workload|hiDPI) type=-string ;;
            *) echo "SOLEIL-TUNE failed bad-key"; exit 3 ;;
          esac
          if [ "$value" = "-" ]; then
            if defaults read "$domain" "$key" >/dev/null 2>&1; then
              defaults delete "$domain" "$key" || { echo "SOLEIL-TUNE failed defaults"; exit 1; }
            fi
          else
            case $value in ''|-*|*[!A-Za-z0-9._-]*) echo "SOLEIL-TUNE failed bad-value"; exit 3 ;; esac
            defaults write "$domain" "$key" "$type" "$value" || { echo "SOLEIL-TUNE failed defaults"; exit 1; }
          fi
        done
        echo "SOLEIL-TUNE written"

        """#), Data(input.utf8))
    }

    static func isSafeDomain(_ domain: String) -> Bool {
        !domain.isEmpty && domain.count <= 255 && domain.unicodeScalars.allSatisfy {
            $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "." || $0 == "-")
        }
    }

    public enum WriteOutcome: Equatable, Sendable {
        case written, needsAdministrator
        case failed(String)
    }

    public static func writeOutcome(_ output: RemoteCommandOutput) -> WriteOutcome {
        let text = output.text
        if text.contains("SOLEIL-TUNE written") { return .written }
        if text.contains("SOLEIL-TUNE needs-admin") { return .needsAdministrator }
        if let line = text.split(whereSeparator: \.isNewline).first(where: { $0.hasPrefix("SOLEIL-TUNE failed") }) {
            return .failed(String(line.dropFirst("SOLEIL-TUNE failed".count)).trimmingCharacters(in: .whitespaces))
        }
        return .failed(output.stderr.last { !$0.isEmpty } ?? "退出码 \(output.status)")
    }

    /// Restores the exact original value or absence saved for each preference.
    public static func restoreChanges(_ backup: Backup, reading: Reading) -> [Change] {
        items(for: backup.target).compactMap { item in
            guard let original = backup.original[item.id] else { return nil }
            return Change(item: item, previous: reading.selection(for: item), selection: Selection(original))
        }
    }
}
