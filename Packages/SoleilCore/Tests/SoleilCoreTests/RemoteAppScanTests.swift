import XCTest
@testable import SoleilCore

final class RemoteAppScanTests: XCTestCase {
    func testSavedIgnoreScanKeepsAuthenticationAndUsesOneCertificatePolicy() throws {
        var profile = ConnectionProfile()
        profile.name = "Scan test"
        profile.host = "scan.example"
        profile.username = "scanner"
        profile.security.certificatePolicy = .ignore
        profile.extraArguments = "/cert:deny -cert-ignore"
        let preview = try FreeRDPArgBuilder().previewArguments(for: profile)
        let app = RemoteAppScan.launcher(guardSession: true)
        let ignored = try RemoteAppScan.connectionArguments(preview, app: app, certificatePolicy: .ignore)
        XCTAssertEqual(ignored.filter { $0.hasPrefix("/cert:") }, ["/cert:ignore"])
        XCTAssertFalse(ignored.contains("-cert-ignore"))
        XCTAssertTrue(ignored.contains("/u:scanner"))
        XCTAssertTrue(ignored.contains { $0.hasPrefix("/app:") })
        XCTAssertFalse(ignored.contains("-authentication"))

        profile.security.certificatePolicy = .strict
        profile.extraArguments = ""
        let strict = try FreeRDPArgBuilder().previewArguments(for: profile)
        XCTAssertEqual(try RemoteAppScan.connectionArguments(strict, app: app, certificatePolicy: .strict),
                       try RemoteAppLaunch.arguments(strict, app: app))
        XCTAssertTrue(strict.contains("/cert:deny"))
    }

    func testPublishDenialAndSSHForTheSameWindowsHost() {
        let denied = RemoteAppScan.launchFailure(RemoteAppExecResult.notInAllowList)
        XCTAssertEqual(denied.tag, "RAIL_EXEC")
        XCTAssertTrue(denied.detail.contains("允许列表"))
        XCTAssertFalse(denied.detail.contains("管理员身份"))
        var profile = ConnectionProfile()
        profile.host = "scan.example"
        profile.username = "scanner"
        XCTAssertFalse(RemoteAppScan.canReadStartMenuOverSSH(profile))
        profile.tunnel.host = "scan.example"
        profile.tunnel.username = "scanner"
        XCTAssertTrue(RemoteAppScan.canReadStartMenuOverSSH(profile))
        profile.tunnel.port = 0
        XCTAssertFalse(RemoteAppScan.canReadStartMenuOverSSH(profile))
        profile.tunnel.port = nil
        profile.tunnel.host = "jump.example"
        XCTAssertFalse(RemoteAppScan.canReadStartMenuOverSSH(profile))
    }

    func testScanKeepsTrustedEndpointAndAuthenticationFailuresDistinct() throws {
        let noRecord = [
            "[tls_print_new_certificate_warn]: The host key for scan.example:3389 has changed",
            "[tls_print_new_certificate_warn]: The fingerprint for the host key sent by the remote host is aa:bb:01"
        ]
        let tls = SessionOutcome(code: 143, logTail: noRecord)
        let strict = try XCTUnwrap(ExitCodeCatalog.error(for: tls, endpoint: "scan.example", certificatePolicy: .strict))
        XCTAssertEqual(strict.title, "没有可用的 RDP 证书信任记录")
        XCTAssertEqual(strict.action, .certificatePrompt)
        let ignored = try XCTUnwrap(ExitCodeCatalog.error(for: tls, endpoint: "scan.example", certificatePolicy: .ignore))
        XCTAssertEqual(ignored.title, "TLS 握手失败")
        XCTAssertEqual(ignored.action, .retry)
        let unauthenticated = try XCTUnwrap(ExitCodeCatalog.error(
            for: SessionOutcome(code: 132, logTail: noRecord), endpoint: "scan.example", certificatePolicy: .ignore))
        XCTAssertEqual(unauthenticated.action, .reenterPassword)
    }

    func testLauncherPassesFreeRDPAndRAILLimits() throws {
        for guarded in [false, true] {
            let app = RemoteAppScan.launcher(guardSession: guarded)
            XCTAssertNoThrow(try app.validate())
            let argument = try app.engineArgument()
            XCTAssertTrue(argument.hasPrefix(#"/app:program:C:\Windows\System32\conhost.exe,name:"#), argument)
            XCTAssertLessThanOrEqual(app.arguments.utf16.count, 7999)
            XCTAssertTrue(app.arguments.hasPrefix("--headless powershell.exe "))
            XCTAssertTrue(app.arguments.contains(#"Join-Path \\tsclient\SOLSCAN scan.ps1"#))
            XCTAssertEqual(app.arguments.hasSuffix(" -Guard"), guarded)
            guard case let .railExec(program, arguments, _) = try app.executeCommand() else {
                return XCTFail("not a rail-exec")
            }
            XCTAssertEqual(program, RemoteAppScan.host)
            XCTAssertEqual(arguments, app.arguments)
        }
    }

    func testDriveCommandsWireFormat() throws {
        func json(_ command: EngineControlCommand) throws -> [String: Any] {
            let data = try JSONEncoder().encode(EngineControlRequest(id: 9, command: command))
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let add = try json(.driveAdd(name: "SOLSCAN", path: "/tmp/x/scan-1"))
        XCTAssertEqual(add["cmd"] as? String, "drive-add")
        XCTAssertEqual(add["name"] as? String, "SOLSCAN")
        XCTAssertEqual(add["path"] as? String, "/tmp/x/scan-1")
        let remove = try json(.driveRemove(name: "SOLSCAN"))
        XCTAssertEqual(remove["cmd"] as? String, "drive-remove")
        XCTAssertEqual(remove["name"] as? String, "SOLSCAN")
        XCTAssertNil(remove["path"])
    }

    func testScriptIsPlainASCIIWithClosedHereString() {
        let script = RemoteAppScan.script
        XCTAssertTrue(script.unicodeScalars.allSatisfy { $0.isASCII })
        let lines = script.components(separatedBy: "\n")
        XCTAssertEqual(lines.first, "param([string]$Folder, [switch]$Guard)")
        // PowerShell ends a here-string only at the start of a line.
        XCTAssertEqual(lines.filter { $0.hasSuffix("@'") }.count, 1)
        XCTAssertEqual(lines.filter { $0 == "'@" }.count, 1)
        for name in [RemoteAppScan.resultName, RemoteAppScan.doneName] {
            XCTAssertTrue(script.contains("'\(name)'"), name)
        }
        XCTAssertTrue(script.contains(#"'Local\SoleilRemoteAppGuard'"#))
        // Shortcut targets come from both Start menu folders.
        XCTAssertTrue(script.contains("GetFolderPath('CommonPrograms')"))
        XCTAssertTrue(script.contains("$item.GetLink"))
        // Read only: GetLink wants write access, which the all users Start menu refuses.
        XCTAssertTrue(script.contains("New-Object -ComObject WScript.Shell"))
        XCTAssertTrue(script.contains("$wsh.CreateShortcut([string]$item.Path)"))
    }

    func testFolderAndOutcome() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-scan-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        addTeardownBlock { try? FileManager.default.removeItem(at: base) }

        let folder = try RemoteAppScan.makeFolder(in: base)
        XCTAssertEqual(folder.deletingLastPathComponent().standardizedFileURL, base.standardizedFileURL)
        XCTAssertFalse(folder.lastPathComponent.contains("/"))
        let mode = try XCTUnwrap(FileManager.default.attributesOfItem(atPath: folder.path)[.posixPermissions] as? Int)
        XCTAssertEqual(mode, 0o700)
        XCTAssertEqual(try String(contentsOf: folder.appendingPathComponent(RemoteAppScan.scriptName), encoding: .utf8),
                       RemoteAppScan.script)
        XCTAssertNil(RemoteAppScan.outcome(in: folder))

        let icon = Data([0x89, 0x50, 0x4E, 0x47])
        let text = """
        SOLEIL-APPS-V2
        windows\tC:\\Windows
        note\ticons: Add-Type blocked
        app\tVisual Studio Code\tC:\\Users\\leo\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe\tC:\\Users\\leo\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe\t\(icon.base64EncodedString())
        app\tGoogle Chrome\tChrome\tC:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\t
        app\tCalculator\tMicrosoft.WindowsCalculator_8wekyb3d8bbwe!App\t\t
        SOLEIL-APPS-END
        """
        try Data(text.utf8).write(to: folder.appendingPathComponent(RemoteAppScan.resultName))
        try Data("ok\n".utf8).write(to: folder.appendingPathComponent(RemoteAppScan.doneName))
        guard case let .listing(listing, notes) = try XCTUnwrap(RemoteAppScan.outcome(in: folder)) else {
            return XCTFail("no listing")
        }
        XCTAssertEqual(notes, ["icons: Add-Type blocked"])
        XCTAssertEqual(listing.apps.map(\.name), ["Calculator", "Google Chrome", "Visual Studio Code"])

        let code = try XCTUnwrap(listing.apps.last)
        XCTAssertEqual(code.icon, icon)
        let codeApp = RemoteAppCatalog.remoteApp(for: code, windowsFolder: listing.windowsFolder)
        XCTAssertEqual(codeApp.program, #"C:\Users\leo\AppData\Local\Programs\Microsoft VS Code\Code.exe"#)
        XCTAssertEqual(codeApp.arguments, "")
        XCTAssertEqual(codeApp.icon, icon)
        XCTAssertNil(RemoteAppCatalog.problem(for: code, windowsFolder: listing.windowsFolder))

        // A shortcut with its own app id opens its program directly when the scan found it.
        let chrome = RemoteAppCatalog.remoteApp(for: listing.apps[1], windowsFolder: listing.windowsFolder)
        XCTAssertEqual(chrome.program, #"C:\Program Files\Google\Chrome\Application\chrome.exe"#)
        XCTAssertNil(chrome.icon)

        let calculator = RemoteAppCatalog.remoteApp(for: listing.apps[0], windowsFolder: listing.windowsFolder)
        XCTAssertEqual(calculator.program, #"C:\Windows\explorer.exe"#)
        XCTAssertTrue(RemoteAppCatalog.same(calculator, RemoteApp(name: "计算器", program: #"c:\windows\EXPLORER.EXE"#,
                                                                   arguments: calculator.arguments)))
        XCTAssertFalse(RemoteAppCatalog.same(calculator, codeApp))
    }

    /// Windows gives shortcuts with arguments a Microsoft.AutoGenerated id; the scan finds their
    /// .lnk by name and the program opens with the shortcut's arguments and start folder.
    func testShortcutArgumentsAndStartFolder() throws {
        let text = """
        SOLEIL-APPS-V2
        windows\tC:\\Windows
        app\t任务管理器\tMicrosoft.AutoGenerated.{5E8FC15D-96C5-8C7D-B1AF-2757B67E4C6D}\tC:\\Windows\\system32\\Taskmgr.exe\t\t/7\t
        app\tGit Bash\tMicrosoft.AutoGenerated.{0FDD9C6B-6564-1F1F-AB08-B1CDBB7067B3}\tC:\\Program Files\\Git\\git-bash.exe\t\t--cd-to-home\tC:\\Users\\leo\\
        app\tIDLE\tMicrosoft.AutoGenerated.{9FE317DF-C0B4-5C46-A4BD-0CBC53DAE285}\tC:\\Python312\\pythonw.exe\t\t"C:\\Python312\\Lib\\idlelib\\idle.pyw"\tC:\\
        app\t磁盘清理\tC:\\Windows\\system32\\cleanmgr.exe\tC:\\Windows\\system32\\cleanmgr.exe\t
        app\t说明\tC:\\Program Files\\App\\read me.txt\t\t\t/x\tC:\\App
        SOLEIL-APPS-END
        """
        guard case let .listing(listing, _) = RemoteAppScan.outcome(from: text) else { return XCTFail("no listing") }
        let apps = Dictionary(uniqueKeysWithValues: listing.apps.map { ($0.name, $0) })

        let taskManager = try XCTUnwrap(apps["任务管理器"])
        XCTAssertEqual(taskManager.detail, #"C:\Windows\system32\Taskmgr.exe /7"#)
        let taskApp = RemoteAppCatalog.remoteApp(for: taskManager, windowsFolder: listing.windowsFolder)
        XCTAssertEqual(taskApp.program, #"C:\Windows\system32\Taskmgr.exe"#)
        XCTAssertEqual(taskApp.arguments, "/7")
        XCTAssertEqual(taskApp.workingDirectory, "")
        XCTAssertNil(RemoteAppCatalog.problem(for: taskManager, windowsFolder: listing.windowsFolder))
        // Saved by an earlier scan through explorer.exe, or as it opens now: either counts as added.
        let earlier = RemoteApp(name: "任务管理器", program: #"C:\Windows\explorer.exe"#,
                                arguments: #"shell:AppsFolder\Microsoft.AutoGenerated.{5E8FC15D-96C5-8C7D-B1AF-2757B67E4C6D}"#)
        XCTAssertTrue(RemoteAppCatalog.isSaved(taskManager, in: [earlier], windowsFolder: listing.windowsFolder))
        XCTAssertTrue(RemoteAppCatalog.isSaved(taskManager, in: [taskApp], windowsFolder: listing.windowsFolder))
        XCTAssertFalse(RemoteAppCatalog.isSaved(taskManager, in: [RemoteApp(name: "x", program: taskApp.program)],
                                                windowsFolder: listing.windowsFolder))

        // A start folder loses its trailing backslash, which FreeRDP would read as an escape.
        let bash = RemoteAppCatalog.remoteApp(for: try XCTUnwrap(apps["Git Bash"]), windowsFolder: listing.windowsFolder)
        XCTAssertEqual(bash.program, #"C:\Program Files\Git\git-bash.exe"#)
        XCTAssertEqual(bash.arguments, "--cd-to-home")
        XCTAssertEqual(bash.workingDirectory, #"C:\Users\leo"#)
        XCTAssertNoThrow(try bash.engineArgument())

        // Quoted arguments cannot reach /app:, so explorer.exe opens the shortcut instead; a drive
        // root as start folder is left out.
        let idle = try XCTUnwrap(apps["IDLE"])
        let idleApp = RemoteAppCatalog.remoteApp(for: idle, windowsFolder: listing.windowsFolder)
        XCTAssertEqual(idleApp.program, #"C:\Windows\explorer.exe"#)
        XCTAssertEqual(idleApp.arguments, #"shell:AppsFolder\Microsoft.AutoGenerated.{9FE317DF-C0B4-5C46-A4BD-0CBC53DAE285}"#)
        XCTAssertEqual(idleApp.workingDirectory, "")
        XCTAssertNil(RemoteAppCatalog.problem(for: idle, windowsFolder: listing.windowsFolder))
        XCTAssertEqual(RemoteAppCatalog.remoteApp(for: StartApp(name: "根", appID: "x", program: #"C:\a.exe"#,
                                                                 workingDirectory: #"C:\"#),
                                                  windowsFolder: listing.windowsFolder).workingDirectory, "")

        // An entry without a shortcut program keeps neither.
        let cleanup = try XCTUnwrap(apps["磁盘清理"])
        XCTAssertNil(cleanup.arguments)
        XCTAssertEqual(cleanup.detail, #"C:\Windows\system32\cleanmgr.exe"#)
        let readme = try XCTUnwrap(apps["说明"])
        XCTAssertNil(readme.arguments)
        XCTAssertNil(readme.workingDirectory)
        XCTAssertEqual(RemoteAppCatalog.problem(for: readme, windowsFolder: listing.windowsFolder), "路径里有空格，只能打开程序文件")
    }

    func testFailedOutcomes() {
        XCTAssertEqual(RemoteAppScan.outcome(from: "error\tAccess is denied\n"), .failed("Access is denied"))
        XCTAssertEqual(RemoteAppScan.outcome(from: "garbage"), .failed("Windows 写回的结果格式不对。"))
    }

    func testIconSurvivesTheProfile() throws {
        let app = RemoteApp(name: "a", program: #"C:\a.exe"#, icon: Data([1, 2, 3]))
        let decoded = try JSONDecoder().decode(RemoteApp.self, from: JSONEncoder().encode(app))
        XCTAssertEqual(decoded, app)
        let legacy = try JSONDecoder().decode(RemoteApp.self,
                                              from: Data(#"{"name":"x","program":"C:\\x.exe"}"#.utf8))
        XCTAssertNil(legacy.icon)
    }
}
