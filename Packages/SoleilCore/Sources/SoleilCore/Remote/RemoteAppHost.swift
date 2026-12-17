import Foundation

/// Whether a Windows computer opens any program as a RemoteApp, or only published ones.
///
/// Source, checked 2026-11-28: Microsoft Learn, "fDisabledAllowList"
/// (Microsoft-Windows-TerminalServices-Publishing-WMIProvider): a DWORD under
/// `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList`;
/// 0 (default) checks and enforces the allow list, 1 does not. New connections read it.
public enum RemoteAppAllowList {
    public struct Reading: Equatable, Sendable {
        public var isAdministrator = false
        public var keyExists = false
        /// nil when the value does not exist (or is not a number).
        public var value: Int?

        public init(isAdministrator: Bool = false, keyExists: Bool = false, value: Int? = nil) {
            self.isAdministrator = isAdministrator
            self.keyExists = keyExists
            self.value = value
        }

        public var allowsAnyProgram: Bool { value == 1 }
        public var canChange: Bool { value == nil || value == 0 || value == 1 }
    }

    public static let readScript = RemoteScript.powershell(#"""
    $ErrorActionPreference = 'SilentlyContinue'
    'SOLEIL-RAIL-V1'
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    "admin`t" + [int]$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $path = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList'
    "key`t" + [int](Test-Path -LiteralPath $path)
    $key = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
    $name = 'fDisabledAllowList'
    if (!$key -or $key.GetValueNames() -notcontains $name) { "value`t-" }
    elseif ($key.GetValueKind($name) -ne 'DWord') { "value`tunsupported" }
    else { "value`t" + [string]$key.GetValue($name) }
    """#)

    public static func parseReading(_ text: String) -> Reading? {
        var lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        guard let start = lines.firstIndex(of: "SOLEIL-RAIL-V1") else { return nil }
        lines.removeSubrange(...start)
        var reading = Reading()
        var sawValue = false
        for line in lines {
            let fields = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            guard fields.count >= 2 else { continue }
            switch fields[0] {
            case "admin": reading.isAdministrator = fields[1] == "1"
            case "key": reading.keyExists = fields[1] == "1"
            case "value":
                sawValue = true
                if fields[1] != "-" {
                    guard let value = Int(fields[1]) else { return nil }
                    reading.value = value
                }
            default: break
            }
        }
        return sawValue ? reading : nil
    }

    /// Sets the value (0 or 1) or, for nil, deletes it. Only constants reach the script.
    public static func writeScript(_ value: Int?, removeEmptyKey: Bool = false) -> RemoteScript? {
        let body: String
        switch value {
        case .some(let number):
            guard number == 0 || number == 1 else { return nil }
            body = """
              if (-not (Test-Path -LiteralPath $path)) { New-Item -Path $path -Force | Out-Null }
              New-ItemProperty -LiteralPath $path -Name 'fDisabledAllowList' -PropertyType DWord -Value \(number) -Force | Out-Null

            """
        case .none:
            body = """
              if (Test-Path -LiteralPath $path) {
                $key = Get-Item -LiteralPath $path
                if ($key.GetValueNames() -contains 'fDisabledAllowList') {
                  Remove-ItemProperty -LiteralPath $path -Name 'fDisabledAllowList'
                }
              }

            """ + (removeEmptyKey ? """
              $key = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
              if ($key -and $key.ValueCount -eq 0 -and $key.SubKeyCount -eq 0) { Remove-Item -LiteralPath $path }

            """ : "")
        }
        return .powershell(#"""
        $ErrorActionPreference = 'Stop'
        $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
        if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'SOLEIL-RAIL needs-admin'; exit 0 }
        $path = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList'
        try {
        """# + "\n" + body + #"""
          'SOLEIL-RAIL written'
        } catch {
          'SOLEIL-RAIL failed ' + $_.Exception.Message
        }
        """#)
    }

    public static func writeOutcome(_ output: RemoteCommandOutput) -> ServerTuning.WriteOutcome {
        let text = output.text
        if text.contains("SOLEIL-RAIL written") { return .written }
        if text.contains("SOLEIL-RAIL needs-admin") { return .needsAdministrator }
        if let line = text.split(whereSeparator: \.isNewline).first(where: { $0.hasPrefix("SOLEIL-RAIL failed") }) {
            return .failed(String(line.dropFirst("SOLEIL-RAIL failed".count)).trimmingCharacters(in: .whitespaces))
        }
        return .failed(output.stderr.last { !$0.isEmpty } ?? "退出码 \(output.status)")
    }

    /// The value before Soleil changed it, kept on this Mac (0600) until restored.
    public struct Backup: Codable, Equatable, Sendable {
        /// `SSHTunnelOptions.summary` of the server it was taken on.
        public var server: String
        public var savedAt: Date
        /// nil when the value did not exist; restoring then deletes it.
        public var original: Int?
        /// Soleil created the key; restoring removes it again when it is empty.
        public var createdKey: Bool

        public init(server: String, savedAt: Date = Date(), original: Int?, createdKey: Bool) {
            self.server = server
            self.savedAt = savedAt
            self.original = original
            self.createdKey = createdKey
        }

        public init(of reading: Reading, server: String) {
            self.init(server: server, original: reading.value, createdKey: !reading.keyExists)
        }

        /// What restoring writes (nil deletes); a value other than 0 or 1 cannot be written back.
        public var restoreValue: Int?? {
            guard let original else { return .some(nil) }
            return original == 0 || original == 1 ? .some(original) : nil
        }
    }
}

extension RemoteHostStore {
    /// AD2 backups of `fDisabledAllowList`.
    public static let remoteAppAllowList = RemoteHostStore(folder: "remoteapp-allow-list")
}

/// A program from the Windows Start menu (`Get-StartApps`, or the RDP scan).
public struct StartApp: Hashable, Sendable, Identifiable {
    public var name: String
    /// A path (known folders already resolved) or an application user model ID.
    public var appID: String
    /// The program file the entry opens without arguments, when the scan found one.
    public var program: String?
    /// PNG from the scan.
    public var icon: Data?
    /// The arguments and start folder of the Start menu shortcut `program` came from.
    public var arguments: String?
    public var workingDirectory: String?
    public var id: String { appID }

    public init(name: String, appID: String, program: String? = nil, icon: Data? = nil,
                arguments: String? = nil, workingDirectory: String? = nil) {
        self.name = name
        self.appID = appID
        self.program = program
        self.icon = icon
        self.arguments = arguments
        self.workingDirectory = workingDirectory
    }

    /// What a list shows under the name: the program with its arguments, else the app id.
    public var detail: String {
        guard let program else { return appID }
        guard let arguments, !arguments.isEmpty else { return program }
        return program + " " + arguments
    }
}

public enum RemoteAppCatalog {
    /// Lists the SSH user's Start menu. Known folder IDs (`{GUID}\notepad.exe`) become paths.
    public static let startAppsScript = RemoteScript.powershell(#"""
    $ErrorActionPreference = 'SilentlyContinue'
    'SOLEIL-APPS-V1'
    $folders = @{
      '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}' = [Environment]::GetFolderPath('System')
      '{D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27}' = [Environment]::GetFolderPath('SystemX86')
      '{6D809377-6AF0-444B-8957-A3773F02200E}' = [Environment]::GetFolderPath('ProgramFiles')
      '{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}' = [Environment]::GetFolderPath('ProgramFilesX86')
      '{F38BF404-1D43-42F2-9305-67DE0B28FC23}' = [Environment]::GetFolderPath('Windows')
    }
    "windows`t" + [Environment]::GetFolderPath('Windows')
    foreach ($app in Get-StartApps) {
      $id = [string]$app.AppID
      if ($id -match '^(\{[0-9A-Fa-f-]{36}\})\\(.+)$' -and $folders.ContainsKey($Matches[1])) {
        $id = Join-Path $folders[$Matches[1]] $Matches[2]
      }
      "app`t" + ([string]$app.Name -replace "[`t`r`n]", ' ') + "`t" + ($id -replace "[`t`r`n]", ' ')
    }
    'SOLEIL-APPS-END'
    """#)

    public struct Listing: Equatable, Sendable {
        public var windowsFolder: String
        public var apps: [StartApp]
    }

    /// V1 (SSH): `app<TAB>name<TAB>id`. V2 (`RemoteAppScan`) adds `<TAB>program<TAB>icon (base64 PNG)`,
    /// either of them empty.
    public static func parse(_ text: String) -> Listing? {
        let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        guard let start = lines.firstIndex(where: { $0 == "SOLEIL-APPS-V1" || $0 == "SOLEIL-APPS-V2" }),
              lines.contains("SOLEIL-APPS-END") else { return nil }
        var listing = Listing(windowsFolder: #"C:\Windows"#, apps: [])
        var seen: Set<String> = []
        for line in lines[(start + 1)...] {
            let fields = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            switch fields.first {
            case "windows" where fields.count >= 2 && !fields[1].isEmpty:
                listing.windowsFolder = fields[1]
            case "app" where fields.count >= 3:
                let name = fields[1].trimmingCharacters(in: .whitespaces)
                let appID = fields[2].trimmingCharacters(in: .whitespaces)
                guard !name.isEmpty, !appID.isEmpty, seen.insert(appID.lowercased()).inserted else { continue }
                let program = fields.count > 3 ? fields[3].trimmingCharacters(in: .whitespaces) : ""
                let maximumBase64Size = ((RemoteAppScan.maximumIconSize + 2) / 3) * 4
                let icon: Data?
                if fields.count > 4, !fields[4].isEmpty, fields[4].utf8.count <= maximumBase64Size,
                   let data = Data(base64Encoded: fields[4]), data.count <= RemoteAppScan.maximumIconSize {
                    icon = data
                } else {
                    icon = nil
                }
                func optional(_ index: Int) -> String? {
                    guard fields.count > index else { return nil }
                    let value = fields[index].trimmingCharacters(in: .whitespaces)
                    return value.isEmpty ? nil : value
                }
                listing.apps.append(StartApp(name: name, appID: appID, program: program.isEmpty ? nil : program,
                                             icon: icon, arguments: program.isEmpty ? nil : optional(5),
                                             workingDirectory: program.isEmpty ? nil : optional(6)))
            default: continue
            }
        }
        listing.apps.sort { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        return listing
    }

    /// The RemoteApp for a Start menu entry: its program file when the scan found one; anything
    /// else (a packaged app, a shortcut target that is not a program, arguments FreeRDP cannot
    /// carry) opened through `explorer.exe shell:AppsFolder\…`.
    public static func remoteApp(for app: StartApp, windowsFolder: String) -> RemoteApp {
        programRemoteApp(for: app) ?? explorerRemoteApp(for: app, windowsFolder: windowsFolder)
    }

    /// Whether a list already holds the entry: as it opens now, or through explorer.exe as an
    /// earlier scan saved it (before shortcut arguments were read).
    public static func isSaved(_ app: StartApp, in apps: [RemoteApp], windowsFolder: String) -> Bool {
        let current = remoteApp(for: app, windowsFolder: windowsFolder)
        let explorer = explorerRemoteApp(for: app, windowsFolder: windowsFolder)
        return apps.contains { same($0, current) || same($0, explorer) }
    }

    static func explorerRemoteApp(for app: StartApp, windowsFolder: String) -> RemoteApp {
        let folder = windowsFolder.hasSuffix(#"\"#) ? String(windowsFolder.dropLast()) : windowsFolder
        return RemoteApp(name: app.name, program: folder + #"\explorer.exe"#,
                         arguments: isPath(app.appID) ? app.appID : #"shell:AppsFolder\"# + app.appID, icon: app.icon)
    }

    /// The program file itself: the scanned program with its shortcut's arguments and start
    /// folder, or an app id that is a program path. nil when only explorer.exe can open the entry.
    static func programRemoteApp(for app: StartApp) -> RemoteApp? {
        if let program = app.program, isProgramPath(program) {
            var remote = RemoteApp(name: app.name, program: program, arguments: app.arguments ?? "", icon: app.icon)
            if var folder = app.workingDirectory {
                // FreeRDP reads a trailing backslash as an escape; a drive root keeps no start folder.
                while folder.count > 3, folder.hasSuffix(#"\"#) { folder.removeLast() }
                if RemoteApp.isSafe(folder) { remote.workingDirectory = folder }
            }
            if remote.arguments.isEmpty || (try? remote.validate()) != nil { return remote }
        }
        if isProgramPath(app.appID) { return RemoteApp(name: app.name, program: app.appID, icon: app.icon) }
        return nil
    }

    static func isPath(_ value: String) -> Bool {
        value.count > 3 && value.dropFirst().hasPrefix(#":\"#)
    }

    static func isProgramPath(_ path: String) -> Bool {
        isPath(path) && path.lowercased().hasSuffix(".exe")
    }

    /// The same program and arguments, whatever the names (a list holds each program once).
    public static func same(_ a: RemoteApp, _ b: RemoteApp) -> Bool {
        a.trimmed.program.caseInsensitiveCompare(b.trimmed.program) == .orderedSame
            && a.trimmed.arguments.caseInsensitiveCompare(b.trimmed.arguments) == .orderedSame
    }

    /// Why an entry cannot be added, if it cannot.
    public static func problem(for app: StartApp, windowsFolder: String) -> String? {
        let remote = remoteApp(for: app, windowsFolder: windowsFolder)
        // explorer.exe gets the path as one argument, and quotes cannot reach /app:.
        if programRemoteApp(for: app) == nil, remote.arguments.contains(" ") { return "路径里有空格，只能打开程序文件" }
        do throws(RemoteAppError) {
            try remote.validate()
            return nil
        } catch {
            return error.message
        }
    }
}
