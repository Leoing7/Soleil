import Foundation

/// The Windows Start menu read through the RDP session itself, for devices without an SSH
/// server. Soleil lends the RemoteApp session a private folder of the engine's control directory
/// as `\\tsclient\SOLSCAN` (engine `drive-add`), opens a hidden PowerShell that runs `scan.ps1`
/// from it and writes the programs (with icons) back into it, then takes the folder away again.
public enum RemoteAppScan {
    /// Up to 7 ASCII letters or digits (engine rule), so the share and DOS names match.
    public static let driveName = "SOLSCAN"
    public static let scriptName = "scan.ps1"
    public static let resultName = "apps.txt"
    public static let doneName = "done.txt"
    static let maximumResultSize = 16 << 20
    static let maximumIconSize = 64 << 10
    static let share = #"\\tsclient\"# + driveName

    /// `conhost --headless` runs PowerShell without any console window, so nothing flashes on
    /// the Mac and Windows Terminal (the default terminal on Windows 11) is never opened.
    public static let host = #"C:\Windows\System32\conhost.exe"#

    public static func launchFailure(_ result: Int) -> SessionError {
        SessionError(code: result, tag: "RAIL_EXEC", title: "Windows 没有打开扫描程序",
                     detail: RemoteAppExecResult.reason(result), action: .editConnection)
    }

    public static func canReadStartMenuOverSSH(_ profile: ConnectionProfile) -> Bool {
        RDPServiceRescue.applies(to: profile)
            && profile.tunnel.validationIssues().isEmpty
            && (profile.remoteSystem == nil || profile.remoteSystem == .windows)
    }

    public static func connectionArguments(_ arguments: [String], app: RemoteApp,
                                           certificatePolicy: CertificatePolicy) throws(RemoteAppError) -> [String] {
        var result = try RemoteAppLaunch.arguments(arguments, app: app)
        if certificatePolicy == .ignore {
            // The saved device explicitly ignores RDP certificates for this scan.
            // Keep one value even if the device also has an old certificate argument.
            result.removeAll { argument in
                let name = FreeRDPArgBuilder.optionName(of: argument)
                return name == "cert" || name == "cert-ignore"
            }
            result.append("/cert:ignore")
        }
        return result
    }

    /// The program that runs the scan. It waits up to 90 s for the folder, then runs `scan.ps1`
    /// from it as a script block (no execution policy applies). Commas and quotes cannot reach
    /// FreeRDP's `/app:`, so the command has none.
    ///
    /// `guardSession`: the scan is the first program of a new RemoteApp connection. Windows logs a
    /// RemoteApp session off when its last program exits, which on a single-session Windows
    /// closes everything the user had open there; so the script then keeps running hidden until
    /// someone signs in at the computer itself (one such guard per session).
    public static func launcher(guardSession: Bool) -> RemoteApp {
        let command = "$p=Join-Path \(share) \(scriptName);$t=(Get-Date).AddSeconds(90);"
            + "while(-not(Test-Path -LiteralPath $p) -and ((Get-Date) -lt $t)){Start-Sleep -Milliseconds 500};"
            + "& ([ScriptBlock]::Create([IO.File]::ReadAllText($p))) (Split-Path $p)"
            + (guardSession ? " -Guard" : "")
        return RemoteApp(name: "Soleil 程序扫描", program: host,
                         arguments: "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass "
                            + "-WindowStyle Hidden -Command " + command)
    }

    /// A fresh private folder (0700) with the script, directly inside the control directory
    /// (the engine accepts no other folder).
    public static func makeFolder(in directory: URL) throws -> URL {
        let folder = directory.appendingPathComponent("scan-" + UUID().uuidString.prefix(8).lowercased(),
                                                      isDirectory: true)
        let manager = FileManager.default
        try manager.createDirectory(at: folder, withIntermediateDirectories: false,
                                    attributes: [.posixPermissions: 0o700])
        do {
            try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
            try Data(script.utf8).write(to: folder.appendingPathComponent(scriptName), options: .withoutOverwriting)
        } catch {
            try? manager.removeItem(at: folder)
            throw error
        }
        return folder
    }

    public enum Outcome: Equatable, Sendable {
        case listing(RemoteAppCatalog.Listing, notes: [String])
        case failed(String)
    }

    /// nil until the scan has written `done.txt`.
    public static func outcome(in folder: URL) -> Outcome? {
        let manager = FileManager.default
        guard manager.fileExists(atPath: folder.appendingPathComponent(doneName).path) else { return nil }
        let result = folder.appendingPathComponent(resultName)
        guard let size = (try? manager.attributesOfItem(atPath: result.path))?[.size] as? Int,
              size <= maximumResultSize,
              let data = try? Data(contentsOf: result),
              let text = String(data: data, encoding: .utf8) else {
            return .failed("Windows 写回的结果读不出来。")
        }
        return outcome(from: text)
    }

    static func outcome(from text: String) -> Outcome {
        let lines = text.split(whereSeparator: \.isNewline)
        func values(_ kind: String) -> [String] {
            lines.compactMap { line in
                let fields = line.split(separator: "\t", maxSplits: 1, omittingEmptySubsequences: false)
                guard fields.count == 2, fields[0] == kind else { return nil }
                let value = fields[1].trimmingCharacters(in: .whitespaces)
                return value.isEmpty ? nil : value
            }
        }
        if let error = values("error").first { return .failed(error) }
        guard let listing = RemoteAppCatalog.parse(text) else { return .failed("Windows 写回的结果格式不对。") }
        return .listing(listing, notes: values("note"))
    }

    // MARK: scan.ps1

    /// Windows PowerShell 5.1. Lines: `windows<TAB>folder`,
    /// `app<TAB>name<TAB>id<TAB>program<TAB>icon<TAB>arguments<TAB>start folder` (the last two only
    /// from a Start menu shortcut), `note<TAB>…` (icons unavailable), `error<TAB>…` (no list). Icons and known folders come
    /// from the shell through a small C# helper; without it (Add-Type blocked) the list still
    /// comes back, without icons.
    public static let script = #"""
    param([string]$Folder, [switch]$Guard)
    # Soleil: lists this account's Start menu programs for the device's RemoteApp list. The folder
    # \\tsclient\SOLSCAN is lent by Soleil for this scan only and taken away afterwards.
    $ErrorActionPreference = 'SilentlyContinue'
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    function Clean([string]$text) { if ($null -eq $text) { return '' }; return ($text -replace "[`t`r`n]", ' ').Trim() }
    $native = $false
    try {
      Add-Type -ReferencedAssemblies System.Drawing -ErrorAction Stop -TypeDefinition @'
    using System;
    using System.Drawing;
    using System.Drawing.Imaging;
    using System.IO;
    using System.Runtime.InteropServices;

    public static class SoleilShell
    {
        [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IShellItemImageFactory
        {
            [PreserveSig] int GetImage(NativeSize size, int flags, out IntPtr bitmap);
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeSize { public int Width; public int Height; }

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeBitmap
        {
            public int Type; public int Width; public int Height; public int WidthBytes;
            public ushort Planes; public ushort BitsPixel; public IntPtr Bits;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BitmapInfoHeader
        {
            public uint Size; public int Width; public int Height; public ushort Planes; public ushort BitCount;
            public uint Compression; public uint SizeImage; public int XPelsPerMeter; public int YPelsPerMeter;
            public uint ClrUsed; public uint ClrImportant;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct DibSection
        {
            public NativeBitmap Bitmap; public BitmapInfoHeader Header;
            public uint Field0; public uint Field1; public uint Field2;
            public IntPtr Section; public uint Offset;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid riid,
            [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory item);

        [DllImport("shell32.dll")]
        private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);

        [DllImport("gdi32.dll")]
        private static extern int GetObject(IntPtr handle, int size, out DibSection section);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr handle);

        [DllImport("kernel32.dll")]
        public static extern uint WTSGetActiveConsoleSessionId();

        public static string KnownFolder(string id)
        {
            Guid guid;
            if (!Guid.TryParse(id, out guid)) return null;
            IntPtr path;
            if (SHGetKnownFolderPath(ref guid, 0, IntPtr.Zero, out path) != 0) return null;
            try { return Marshal.PtrToStringUni(path); }
            finally { Marshal.FreeCoTaskMem(path); }
        }

        public static string Png(string parsingName, int pixels)
        {
            Guid riid = typeof(IShellItemImageFactory).GUID;
            IShellItemImageFactory factory;
            if (SHCreateItemFromParsingName(parsingName, IntPtr.Zero, ref riid, out factory) != 0 || factory == null) return null;
            IntPtr handle = IntPtr.Zero;
            try
            {
                NativeSize size;
                size.Width = pixels;
                size.Height = pixels;
                if (factory.GetImage(size, 0x4, out handle) != 0 || handle == IntPtr.Zero) return null;
                DibSection dib;
                if (GetObject(handle, Marshal.SizeOf(typeof(DibSection)), out dib) == 0 || dib.Bitmap.BitsPixel != 32
                    || dib.Bitmap.Bits == IntPtr.Zero)
                {
                    using (Image plain = Image.FromHbitmap(handle)) { return Encode(plain); }
                }
                int width = dib.Bitmap.Width;
                int height = dib.Bitmap.Height;
                using (Bitmap view = new Bitmap(width, height, dib.Bitmap.WidthBytes, PixelFormat.Format32bppPArgb, dib.Bitmap.Bits))
                using (Bitmap copy = view.Clone(new Rectangle(0, 0, width, height), PixelFormat.Format32bppArgb))
                {
                    if (dib.Header.Height > 0) copy.RotateFlip(RotateFlipType.RotateNoneFlipY);
                    return Encode(copy);
                }
            }
            finally
            {
                if (handle != IntPtr.Zero) DeleteObject(handle);
                Marshal.ReleaseComObject(factory);
            }
        }

        private static string Encode(Image image)
        {
            const int maximumBytes = 64 * 1024;
            byte[] png = PngBytes(image);
            if (png.Length <= maximumBytes) return Convert.ToBase64String(png);
            using (Bitmap resized = new Bitmap(96, 96, PixelFormat.Format32bppArgb))
            using (Graphics graphics = Graphics.FromImage(resized))
            {
                graphics.CompositingMode = System.Drawing.Drawing2D.CompositingMode.SourceCopy;
                graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                graphics.DrawImage(image, new Rectangle(0, 0, 96, 96));
                png = PngBytes(resized);
                return png.Length <= maximumBytes ? Convert.ToBase64String(png) : null;
            }
        }

        private static byte[] PngBytes(Image image)
        {
            using (MemoryStream stream = new MemoryStream())
            {
                image.Save(stream, ImageFormat.Png);
                return stream.ToArray();
            }
        }
    }
    '@
      $native = $true
    } catch { $notes = 'icons: ' + (Clean $_.Exception.Message) }

    $folders = @{
      '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}' = [Environment]::GetFolderPath('System')
      '{D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27}' = [Environment]::GetFolderPath('SystemX86')
      '{6D809377-6AF0-444B-8957-A3773F02200E}' = [Environment]::GetFolderPath('ProgramFiles')
      '{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}' = [Environment]::GetFolderPath('ProgramFilesX86')
      '{F38BF404-1D43-42F2-9305-67DE0B28FC23}' = [Environment]::GetFolderPath('Windows')
      '{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}' = [Environment]::GetFolderPath('LocalApplicationData')
      '{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}' = [Environment]::GetFolderPath('ApplicationData')
    }
    function Resolve-AppPath([string]$id) {
      if ($id -match '^(\{[0-9A-Fa-f-]{36}\})\\(.+)$') {
        $known = $Matches[1]
        $rest = $Matches[2]
        $base = $null
        if ($native) { $base = [SoleilShell]::KnownFolder($known) }
        if (-not $base) { $base = $folders[$known] }
        if ($base) { return (Join-Path $base $rest) }
      }
      return $id
    }
    function Is-Program([string]$path) {
      return ($path -match '^[A-Za-z]:\\.+\.exe$') -and (Test-Path -LiteralPath $path -PathType Leaf)
    }
    # Start menu shortcuts by their shown (localized) name, for entries whose own target is
    # unknown. Windows gives a shortcut a Microsoft.AutoGenerated id mostly when it has arguments
    # (Task Manager /7, Git Bash --cd-to-home), so the value keeps them and the start folder:
    # program TAB arguments TAB folder. A name with two different values stays unknown.
    # FolderItem.GetLink opens the shortcut for writing, which a standard account may not do in
    # the all users Start menu; WScript.Shell only reads it. Installer targets are advertised
    # (MSI) shortcuts, not the program.
    $links = @{}
    $wsh = $null
    try { $wsh = New-Object -ComObject WScript.Shell } catch { $wsh = $null }
    $installer = (Join-Path ([Environment]::GetFolderPath('Windows')) 'Installer') + '\'
    function Add-Links($folder, [int]$depth) {
      if ($null -eq $folder -or $depth -gt 6) { return }
      foreach ($item in $folder.Items()) {
        if ($links.Count -ge 5000) { return }
        try {
          if ($item.IsLink) {
            if ($wsh) {
              $link = $wsh.CreateShortcut([string]$item.Path)
              $target = [string]$link.TargetPath
            } else {
              $link = $item.GetLink
              $target = [string]$link.Path
            }
            $path = [Environment]::ExpandEnvironmentVariables($target)
            if ((Is-Program $path) -and -not $path.StartsWith($installer, [StringComparison]::OrdinalIgnoreCase)) {
              $value = (Clean $path) + "`t" + (Clean ([Environment]::ExpandEnvironmentVariables([string]$link.Arguments))) + "`t" + (Clean ([Environment]::ExpandEnvironmentVariables([string]$link.WorkingDirectory)))
              $key = [string]$item.Name
              if ($links.ContainsKey($key) -and $links[$key] -ne $value) { $links[$key] = '' } else { $links[$key] = $value }
            }
          } elseif ($item.IsFolder) {
            Add-Links $item.GetFolder ($depth + 1)
          }
        } catch { }
      }
    }

    try {
      $out = New-Object System.Collections.Generic.List[string]
      $out.Add('SOLEIL-APPS-V2')
      $out.Add("windows`t" + [Environment]::GetFolderPath('Windows'))
      if ($notes) { $out.Add("note`t" + $notes) }
      $entries = New-Object System.Collections.Generic.List[object]
      try {
        $shell = New-Object -ComObject Shell.Application
        foreach ($start in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('CommonPrograms'))) {
          if ($start) { try { Add-Links $shell.NameSpace($start) 0 } catch { } }
        }
        foreach ($item in $shell.NameSpace('shell:::{4234d49b-0245-4df3-b780-3893943456e1}').Items()) {
          $entries.Add([pscustomobject]@{ Name = [string]$item.Name; Id = [string]$item.Path; Item = $item })
        }
      } catch { }
      if ($entries.Count -eq 0) {
        foreach ($app in Get-StartApps) {
          $entries.Add([pscustomobject]@{ Name = [string]$app.Name; Id = [string]$app.AppID; Item = $null })
        }
      }
      $rows = New-Object System.Collections.Generic.List[object]
      $remainingIconBytes = \#(maximumResultSize) - $utf8.GetByteCount("SOLEIL-APPS-END`n")
      foreach ($line in $out) { $remainingIconBytes -= $utf8.GetByteCount($line) + 1 }
      foreach ($entry in $entries) {
        if (-not $entry.Name -or -not $entry.Id) { continue }
        $id = Resolve-AppPath $entry.Id
        $program = ''
        if (Is-Program $id) {
          $program = $id
        } elseif ($entry.Item) {
          $target = [string]$entry.Item.ExtendedProperty('System.Link.TargetParsingPath')
          $arguments = [string]$entry.Item.ExtendedProperty('System.Link.Arguments')
          if (-not $arguments.Trim() -and (Is-Program $target)) { $program = $target }
        }
        # Packaged apps (family!app) never come from a shortcut, whatever their name.
        $linkArguments = ''
        $linkFolder = ''
        if (-not $program -and $entry.Id -notmatch '!' -and $links[$entry.Name]) {
          $parts = $links[$entry.Name] -split "`t"
          $program = $parts[0]
          if ($parts.Count -gt 1) { $linkArguments = $parts[1] }
          if ($parts.Count -gt 2) { $linkFolder = $parts[2] }
        }
        $prefix = "app`t" + (Clean $entry.Name) + "`t" + (Clean $id) + "`t" + (Clean $program) + "`t"
        $suffix = "`t" + $linkArguments + "`t" + $linkFolder
        $remainingIconBytes -= $utf8.GetByteCount($prefix) + $utf8.GetByteCount($suffix) + 1
        $rows.Add([pscustomobject]@{ Prefix = $prefix; Suffix = $suffix; Id = $entry.Id })
      }
      # Reserve all app rows first. Icon data must never make the client discard this listing.
      foreach ($row in $rows) {
        $icon = ''
        if ($native -and $remainingIconBytes -gt 0) {
          try {
            $candidate = [string][SoleilShell]::Png('shell:AppsFolder\' + $row.Id, 96)
            if ($candidate.Length -le $remainingIconBytes) {
              $icon = $candidate
              $remainingIconBytes -= $icon.Length
            }
          } catch { $icon = '' }
        }
        $out.Add($row.Prefix + $icon + $row.Suffix)
      }
      $out.Add('SOLEIL-APPS-END')
      [IO.File]::WriteAllText((Join-Path $Folder 'apps.txt'), (($out -join "`n") + "`n"), $utf8)
    } catch {
      [IO.File]::WriteAllText((Join-Path $Folder 'apps.txt'), ("error`t" + (Clean $_.Exception.Message) + "`n"), $utf8)
    }
    [IO.File]::WriteAllText((Join-Path $Folder 'done.txt'), "ok`n", $utf8)

    if ($Guard) {
      $created = $false
      $guardMutex = New-Object System.Threading.Mutex($true, 'Local\SoleilRemoteAppGuard', [ref]$created)
      if ($created) {
        $session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
        while ($true) {
          if ($native) {
            if ([SoleilShell]::WTSGetActiveConsoleSessionId() -eq [uint32]$session) { break }
          } else {
            $name = (Get-ItemProperty -LiteralPath "HKCU:\Volatile Environment\$session").SESSIONNAME
            if ($name -eq 'Console') { break }
          }
          Start-Sleep -Seconds 20
        }
      }
    }
    """#
}
