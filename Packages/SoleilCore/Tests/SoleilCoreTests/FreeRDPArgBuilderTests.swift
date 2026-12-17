import XCTest
@testable import SoleilCore

final class FreeRDPArgBuilderTests: XCTestCase {
    func testPersistentBitmapCacheIsOptInAndUsesAbsolutePerDevicePath() throws {
        var device = profile()
        let cache = BitmapCache().file(for: device.id)
        XCTAssertFalse(try builder.previewArguments(for: device).contains { $0.contains(cache.path) })
        device.experience.persistBitmapCache = true
        let preview = try builder.previewArguments(for: device)
        let option = cache.path.contains(",") ? "/persist-cache-file:" : "/cache:persist-file:"
        XCTAssertTrue(preview.contains(option + cache.path))
        XCTAssertTrue(cache.path.hasPrefix("/"))
    }

    func testAutomaticReconnectArgumentsMatchTheProfile() throws {
        let builder = FreeRDPArgBuilder()
        var profile = ConnectionProfile(name: "Mac mini", host: "mini.local", username: "leo")
        let enabled = try builder.previewArguments(for: profile)
        XCTAssertTrue(enabled.contains("+auto-reconnect"))
        XCTAssertTrue(enabled.contains("/auto-reconnect-max-retries:8"))

        profile.reconnect.enabled = false
        let disabled = try builder.previewArguments(for: profile)
        XCTAssertFalse(disabled.contains("+auto-reconnect"))
        XCTAssertFalse(disabled.contains { $0.hasPrefix("/auto-reconnect-max-retries:") })

        profile.reconnect = ReconnectOptions(maxRetries: 1_001)
        XCTAssertTrue(try builder.previewArguments(for: profile).contains("/auto-reconnect-max-retries:1000"))
    }

    private let builder = FreeRDPArgBuilder()

    private func profile(_ configure: (inout ConnectionProfile) -> Void = { _ in }) -> ConnectionProfile {
        var p = ConnectionProfile(name: "Mac mini", host: "192.168.50.198", port: 3389, username: "leo",
                                  resolution: .fixed(1920, 1080))
        configure(&p)
        return p
    }

    private func args(_ p: ConnectionProfile, screen: ScreenSize? = nil,
                      override: CertificatePolicy? = nil) throws -> [String] {
        try builder.arguments(for: p, password: "s3cret", screen: screen, certificateOverride: override)
    }

    // MARK: Defaults

    func testDefaultArguments() throws {
        XCTAssertEqual(try args(profile()), [
            "/v:192.168.50.198:3389",
            "/u:leo",
            "/p:s3cret",
            "/t:Mac mini",
            "+auto-reconnect",
            "/auto-reconnect-max-retries:8",
            "/size:1920x1080",
            "/gfx:AVC444,AVC420,small-cache:off",
            "+dynamic-resolution",
            "+clipboard",
            "/sound:sys:mac",
            "/cert:tofu",
            "-sdl-connection-dialog",
        ])
    }

    func testFixedArgumentAlwaysPresent() throws {
        for policy in CertificatePolicy.allCases {
            let a = try args(profile { $0.security.certificatePolicy = policy })
            XCTAssertTrue(a.contains("-sdl-connection-dialog"))
        }
    }

    // MARK: Basic fields

    func testIPv6HostIsBracketed() throws {
        let a = try args(profile { $0.host = "fe80::1"; $0.port = 3390 })
        XCTAssertEqual(a.first, "/v:[fe80::1]:3390")
        XCTAssertEqual(profile { $0.host = "fe80::1" }.endpoint, "[fe80::1]:3389")
    }

    func testFieldsAreTrimmed() throws {
        let a = try args(profile { $0.host = " host.local "; $0.username = " leo "; $0.name = " Desk " })
        XCTAssertEqual(Array(a.prefix(4)), ["/v:host.local:3389", "/u:leo", "/p:s3cret", "/t:Desk"])
    }

    /// Tunnel sessions all reach the engine as 127.0.0.1, so the title names device and route.
    func testWindowTitleNamesDeviceAndRoute() throws {
        let p = profile { $0.name = " Mac mini " }
        let routed = try FreeRDPArgBuilder().arguments(for: p, password: "s3cret", tunnelPort: 40001, routeName: " 局域网 ")
        XCTAssertTrue(routed.contains("/t:Mac mini · 局域网"))
        XCTAssertTrue(try FreeRDPArgBuilder().previewArguments(for: p, routeName: "").contains("/t:Mac mini"))
        XCTAssertEqual(FreeRDPArgBuilder.windowTitle(name: "Desk", routeName: nil), "Desk")
        XCTAssertEqual(FreeRDPArgBuilder.windowTitle(name: "Desk", routeName: "  "), "Desk")
    }

    func testDomainUserIsPassedVerbatim() throws {
        XCTAssertTrue(try args(profile { $0.username = #"CORP\leo"# }).contains(#"/u:CORP\leo"#))
    }

    // MARK: Display

    func testFullscreenOmitsSize() throws {
        let a = try args(profile { $0.display.windowMode = .fullscreen })
        XCTAssertTrue(a.contains("/f"))
        XCTAssertFalse(a.contains { $0.hasPrefix("/size:") })
    }

    func testMatchScreenUsesScreenSizeRoundedToEvenWidth() throws {
        let a = try args(profile { $0.resolution = .default }, screen: ScreenSize(width: 1471, height: 920))
        XCTAssertTrue(a.contains("/size:1470x920"))
    }

    func testMatchScreenWithoutScreenFallsBackToStoredSize() throws {
        let a = try args(profile { $0.resolution = ResolutionOption(mode: .matchScreen, width: 2560, height: 1600) })
        XCTAssertTrue(a.contains("/size:2560x1600"))
    }

    func testFixedSizeWidthRoundedToEven() throws {
        XCTAssertTrue(try args(profile { $0.resolution = .fixed(1921, 1081) }).contains("/size:1920x1081"))
    }

    func testCodecMapping() throws {
        let expected: [DisplayOptions.Codec: String] = [
            .avc420: "/gfx:AVC420,small-cache:off", .gfxAuto: "/gfx:small-cache:off",
            .progressive: "/gfx:progressive,small-cache:off",
            .avc444: "/gfx:AVC444,AVC420,small-cache:off", .remoteFX: "/rfx",
        ]
        for (codec, flag) in expected {
            let a = try args(profile { $0.display.codec = codec })
            XCTAssertTrue(a.contains(flag), "\(codec) → \(flag)")
            XCTAssertEqual(a.filter { $0.hasPrefix("/gfx") || $0 == "/rfx" }.count, 1)
        }
    }

    // MARK: Pixel density (screen: 1670×1042 pt usable, 1710×1112 pt full, Retina)

    private let retinaScreen = ScreenSize(width: 1670, height: 1042, scale: 2, fullWidth: 1710, fullHeight: 1112)

    func testRetinaMatchScreenPassesPixels() throws {
        let a = try args(profile { $0.resolution = .default }, screen: retinaScreen)
        XCTAssertTrue(a.contains("/size:3340x2084"))
        XCTAssertFalse(a.contains { $0.hasPrefix("/smart-sizing") })
        XCTAssertTrue(a.contains("+dynamic-resolution"))
    }

    func testRetinaFixedSizeIsPixels() throws {
        let a = try args(profile(), screen: retinaScreen)
        XCTAssertTrue(a.contains("/size:1920x1080"))
        XCTAssertFalse(a.contains { $0.hasPrefix("/smart-sizing") })
    }

    func testStandardMatchScreenScalesPointSessionUp() throws {
        let a = try args(profile { $0.resolution = .default; $0.display.pixelDensity = .standard },
                         screen: retinaScreen)
        XCTAssertTrue(a.contains("/size:3340x2084"))
        XCTAssertTrue(a.contains("/smart-sizing:1670x1042"))
        // FreeRDP rejects /smart-sizing together with +dynamic-resolution.
        XCTAssertTrue(a.contains("-dynamic-resolution"))
        XCTAssertFalse(a.contains("+dynamic-resolution"))
    }

    func testStandardMatchScreenKeepsExactScaleForOddWidths() throws {
        let odd = ScreenSize(width: 1671, height: 1042, scale: 2)
        let a = try args(profile { $0.resolution = .default; $0.display.pixelDensity = .standard }, screen: odd)
        XCTAssertTrue(a.contains("/smart-sizing:1670x1042"))
        XCTAssertTrue(a.contains("/size:3340x2084"))
    }

    func testStandardFixedSizeShowsPointSizeShrunkToFit() throws {
        let fits = try args(profile { $0.resolution = .fixed(1280, 800); $0.display.pixelDensity = .standard },
                            screen: retinaScreen)
        XCTAssertTrue(fits.contains("/size:2560x1600"))
        XCTAssertTrue(fits.contains("/smart-sizing:1280x800"))

        // 1920×1080 is wider than 1670 pt: window 1670×939 pt = 3340×1878 px.
        let large = try args(profile { $0.display.pixelDensity = .standard }, screen: retinaScreen)
        XCTAssertTrue(large.contains("/size:3340x1878"))
        XCTAssertTrue(large.contains("/smart-sizing:1920x1080"))
    }

    func testStandardFullscreenScalesWholeScreenPoints() throws {
        let a = try args(profile { $0.display.windowMode = .fullscreen; $0.display.pixelDensity = .standard },
                         screen: retinaScreen)
        XCTAssertTrue(a.contains("/f"))
        XCTAssertTrue(a.contains("/smart-sizing:1710x1112"))
        XCTAssertFalse(a.contains { $0.hasPrefix("/size:") })
    }

    func testStandardOnNonRetinaScreenNeedsNoSmartSizing() throws {
        let a = try args(profile { $0.resolution = .default; $0.display.pixelDensity = .standard },
                         screen: ScreenSize(width: 1470, height: 920))
        XCTAssertTrue(a.contains("/size:1470x920"))
        XCTAssertFalse(a.contains { $0.hasPrefix("/smart-sizing") })
        XCTAssertTrue(a.contains("-dynamic-resolution"))
    }

    func testPixelDensityDecodingDefaultsToRetina() throws {
        let decoder = JSONDecoder()
        func density(_ json: String) throws -> DisplayOptions.PixelDensity {
            try decoder.decode(DisplayOptions.self, from: Data(json.utf8)).pixelDensity
        }
        XCTAssertEqual(try density(#"{"codec":"avc420"}"#), .retina)
        XCTAssertEqual(try density(#"{"pixelDensity":"standard"}"#), .standard)
        XCTAssertEqual(try density(#"{"pixelDensity":"8k"}"#), .retina)
    }

    func testDynamicResolutionOff() throws {
        XCTAssertTrue(try args(profile { $0.display.dynamicResolution = false }).contains("-dynamic-resolution"))
    }

    func testDesktopScaleUsesScaleDesktopNotScale() throws {
        let auto = try args(profile())
        XCTAssertFalse(auto.contains { $0.hasPrefix("/scale") })
        let a = try args(profile { $0.display.desktopScalePercent = 150 })
        XCTAssertTrue(a.contains("/scale-desktop:150"))
        XCTAssertFalse(a.contains { $0.hasPrefix("/scale:") })
    }

    // MARK: Experience

    func testNetwork() throws {
        XCTAssertTrue(try args(profile { $0.experience.network = .lan }).contains("/network:lan"))
        XCTAssertTrue(try args(profile { $0.experience.network = .auto }).contains("/network:auto"))
        XCTAssertFalse(try args(profile()).contains { $0.hasPrefix("/network") })
    }

    // MARK: Devices

    func testClipboardModes() throws {
        func clipboard(_ mode: DeviceOptions.ClipboardMode) throws -> [String] {
            try args(profile { $0.devices.clipboard = mode }).filter { $0.contains("clipboard") }
        }
        XCTAssertEqual(try clipboard(.bidirectional), ["+clipboard"])
        XCTAssertEqual(try clipboard(.toRemote), ["/clipboard:direction-to:remote,files-to:remote"])
        XCTAssertEqual(try clipboard(.toLocal), ["/clipboard:direction-to:local,files-to:local"])
        XCTAssertEqual(try clipboard(.off), ["-clipboard"])
    }

    func testFilePasteNarrowsTheClipboard() throws {
        func clipboard(_ mode: DeviceOptions.ClipboardMode, files: DeviceOptions.FilePasteMode) throws -> [String] {
            try args(profile { $0.devices.clipboard = mode; $0.devices.filePaste = files })
                .filter { $0.contains("clipboard") }
        }
        // Following the clipboard keeps the old options.
        for mode in DeviceOptions.ClipboardMode.allCases {
            XCTAssertEqual(try clipboard(mode, files: .followClipboard), [mode.argument])
        }
        XCTAssertEqual(try clipboard(.bidirectional, files: .off), ["/clipboard:direction-to:all,files-to:off"])
        XCTAssertEqual(try clipboard(.bidirectional, files: .toRemote), ["/clipboard:direction-to:all,files-to:remote"])
        XCTAssertEqual(try clipboard(.bidirectional, files: .toLocal), ["/clipboard:direction-to:all,files-to:local"])
        XCTAssertEqual(try clipboard(.toRemote, files: .toRemote), ["/clipboard:direction-to:remote,files-to:remote"])
        XCTAssertEqual(try clipboard(.toRemote, files: .off), ["/clipboard:direction-to:remote,files-to:off"])
        // A direction the clipboard does not allow means no files, never more than the clipboard.
        XCTAssertEqual(try clipboard(.toRemote, files: .toLocal), ["/clipboard:direction-to:remote,files-to:off"])
        XCTAssertEqual(try clipboard(.toLocal, files: .toRemote), ["/clipboard:direction-to:local,files-to:off"])
        XCTAssertEqual(try clipboard(.off, files: .toRemote), ["-clipboard"])
    }

    func testFilePasteChoicesFollowTheClipboard() {
        typealias F = DeviceOptions.FilePasteMode
        XCTAssertEqual(F.choices(for: .bidirectional, current: .followClipboard), [.followClipboard, .toRemote, .toLocal, .off])
        XCTAssertEqual(F.choices(for: .toRemote, current: .followClipboard), [.followClipboard, .off])
        XCTAssertEqual(F.choices(for: .toRemote, current: .toLocal), [.followClipboard, .toLocal, .off])
    }

    func testFilePasteDecodesOldAndNewConfigurations() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode(DeviceOptions.self, from: Data(#"{"clipboard":"toRemote"}"#.utf8))
        XCTAssertEqual(old.clipboard, .toRemote)
        XCTAssertEqual(old.filePaste, .followClipboard)
        for mode in DeviceOptions.ClipboardMode.allCases {
            for files in DeviceOptions.FilePasteMode.allCases {
                let options = DeviceOptions(clipboard: mode, filePaste: files)
                let again = try decoder.decode(DeviceOptions.self, from: JSONEncoder().encode(options))
                XCTAssertEqual(again, options)
            }
        }
        let unknown = try decoder.decode(DeviceOptions.self, from: Data(#"{"clipboard":"bidirectional","filePaste":"sideways"}"#.utf8))
        XCTAssertEqual(unknown.filePaste, .followClipboard)
    }

    func testSoundPlayback() throws {
        func sound(_ mode: DeviceOptions.SoundPlayback) throws -> [String] {
            try args(profile { $0.devices.sound = mode }).filter { $0.hasPrefix("/sound") || $0.hasPrefix("/audio-mode") }
        }
        XCTAssertEqual(try sound(.local), ["/sound:sys:mac"])
        XCTAssertEqual(try sound(.remote), ["/audio-mode:server"])
        XCTAssertEqual(try sound(.off), ["/audio-mode:none"])
    }

    func testDeviceRedirectionIsOffByDefault() throws {
        let a = try args(profile())
        for prefix in ["/microphone", "/dvc:rdpecam", "/printer", "/smartcard", "/drive"] {
            XCTAssertFalse(a.contains { $0.hasPrefix(prefix) }, prefix)
        }
    }

    func testDeviceRedirection() throws {
        let a = try args(profile {
            $0.devices.microphone = true
            $0.devices.camera = true
            $0.devices.printers = true
            $0.devices.smartcards = true
        })
        XCTAssertTrue(a.contains("/microphone:sys:mac"))
        XCTAssertTrue(a.contains("/dvc:rdpecam"))
        XCTAssertTrue(a.contains("/printer"))
        XCTAssertTrue(a.contains("/smartcard"))
    }

    func testSharedFoldersAndReadOnlyEnvironment() throws {
        let p = profile {
            $0.devices.shareFolders = true
            $0.devices.folders = [
                SharedFolder(name: "docs", path: "/Users/leo/My Documents", readOnly: true),
                SharedFolder(name: "drop", path: "/Users/leo/Drop"),
                SharedFolder(name: "pics", path: "/Users/leo/Pictures", readOnly: true),
            ]
        }
        let drives = try args(p).filter { $0.hasPrefix("/drive:") }
        XCTAssertEqual(drives, ["/drive:docs,/Users/leo/My Documents", "/drive:drop,/Users/leo/Drop",
                                "/drive:pics,/Users/leo/Pictures"])
        XCTAssertEqual(builder.environment(for: p)["SOLEIL_READONLY_DRIVES"], "docs,pics")

        var off = p
        off.devices.shareFolders = false
        XCTAssertFalse(try args(off).contains { $0.hasPrefix("/drive") }, "the switch turns the whole list off")
        XCTAssertNil(builder.environment(for: off)["SOLEIL_READONLY_DRIVES"])
    }

    func testFolderValidation() {
        func issues(_ folders: [SharedFolder]) -> [ValidationIssue] {
            profile { $0.devices.folders = folders }.validationIssues()
        }
        XCTAssertEqual(issues([SharedFolder(name: "ok-1.x_y", path: "/tmp")]), [])
        XCTAssertEqual(issues([SharedFolder(name: "有空 格", path: "/tmp")]), [.invalidFolderName("有空 格")])
        XCTAssertEqual(issues([SharedFolder(name: "", path: "/tmp")]), [.invalidFolderName("")])
        XCTAssertEqual(issues([SharedFolder(name: "a", path: "/tmp"), SharedFolder(name: "A", path: "/var")]),
                       [.duplicateFolderName("A")])
        XCTAssertEqual(issues([SharedFolder(name: "a", path: "relative")]), [.invalidFolderPath("relative")])
        XCTAssertEqual(issues([SharedFolder(name: "a", path: "/x,y")]), [.invalidFolderPath("/x,y")])
    }

    func testFolderLaunchProblems() {
        var devices = DeviceOptions(shareFolders: true, folders: [
            SharedFolder(name: "docs", path: "/exists", readOnly: true),
            SharedFolder(name: "gone", path: "/missing"),
        ])
        let exists: (String) -> Bool = { $0 == "/exists" }
        XCTAssertEqual(devices.launchProblems(engineEnforcesReadOnly: true, isDirectory: exists).count, 1)
        let other = devices.launchProblems(engineEnforcesReadOnly: false, isDirectory: exists)
        XCTAssertEqual(other.count, 2)
        XCTAssertTrue(other.contains { $0.contains("docs") && $0.contains("只读") })

        devices.shareFolders = false
        XCTAssertEqual(devices.launchProblems(engineEnforcesReadOnly: false, isDirectory: exists), [],
                       "nothing is checked while sharing is off")
    }

    func testSuggestedFolderNames() {
        XCTAssertEqual(SharedFolder.suggestedName(for: "Documents"), "Documents")
        XCTAssertEqual(SharedFolder.suggestedName(for: "My Files (old)"), "My_Files_old")
        XCTAssertEqual(SharedFolder.suggestedName(for: "Café"), "Cafe")
        XCTAssertEqual(SharedFolder.suggestedName(for: "文稿"), "wen_gao")
        XCTAssertEqual(SharedFolder.suggestedName(for: "!!!"), "Folder")
        let existing = [SharedFolder(name: "Downloads", path: "/a")]
        XCTAssertEqual(SharedFolder.suggested(for: "/b/Downloads", existing: existing).name, "Downloads-2")
    }

    // MARK: Certificates

    func testCertificatePolicies() throws {
        let expected: [CertificatePolicy: String?] = [
            .tofu: "/cert:tofu", .prompt: nil, .strict: "/cert:deny", .ignore: "/cert:ignore",
        ]
        for (policy, flag) in expected {
            let certArgs = try args(profile { $0.security.certificatePolicy = policy }).filter { $0.hasPrefix("/cert") }
            XCTAssertEqual(certArgs, flag.map { [$0] } ?? [], "\(policy)")
        }
    }

    func testCertificateOverrideForPromptRetry() throws {
        let a = try args(profile(), override: .prompt)
        XCTAssertFalse(a.contains { $0.hasPrefix("/cert") })
    }

    // MARK: Extra arguments

    func testExtraArgumentsAreSplitAndAppendedLast() throws {
        let a = try args(profile { $0.extraArguments = #"/log-level:INFO  /d:"MY DOMAIN" +auto-reconnect"# })
        XCTAssertEqual(Array(a.suffix(3)), ["/log-level:INFO", "/d:MY DOMAIN", "+auto-reconnect"])
    }

    func testForbiddenExtraArguments() {
        for extra in ["/p:x", "-p:x", "/password:x", "/args-from:stdin", "/from-stdin", "/P:upper"] {
            XCTAssertThrowsError(try FreeRDPArgBuilder.extraArgumentList(extra), extra) { error in
                guard case ArgumentError.forbiddenExtraArgument = error else { return XCTFail("\(error)") }
            }
            XCTAssertFalse(profile { $0.extraArguments = extra }.isValid, extra)
        }
        XCTAssertNoThrow(try FreeRDPArgBuilder.extraArgumentList("/port:1 /pcb:x /printer"))
    }

    func testUnterminatedQuoteIsInvalid() {
        XCTAssertThrowsError(try FreeRDPArgBuilder.extraArgumentList(#"/d:"oops"#))
        XCTAssertFalse(profile { $0.extraArguments = #"/d:"oops"# }.isValid)
    }

    // MARK: Safety

    func testEmptyPasswordRejected() {
        XCTAssertThrowsError(try builder.arguments(for: profile(), password: "")) { error in
            XCTAssertEqual(error as? ArgumentError, .emptyPassword)
        }
    }

    func testPasswordWithNewlineRejected() {
        XCTAssertThrowsError(try builder.arguments(for: profile(), password: "line1\nline2")) { error in
            XCTAssertEqual(error as? ArgumentError, .containsNewline(index: 2))
        }
        XCTAssertThrowsError(try builder.arguments(for: profile(), password: "cr\r"))
    }

    func testInvalidProfileRejected() {
        XCTAssertThrowsError(try args(profile { $0.host = "" })) { error in
            guard case let ArgumentError.invalidProfile(issues) = error else { return XCTFail("\(error)") }
            XCTAssertEqual(issues, [.emptyHost])
        }
        XCTAssertThrowsError(try args(profile { $0.name = "a\nb" }))
    }

    func testPreviewRedactsPassword() throws {
        let preview = try builder.previewArguments(for: profile())
        XCTAssertTrue(preview.contains("/p:********"))
        XCTAssertFalse(preview.joined().contains("s3cret"))
    }

    func testShellCommandQuoting() throws {
        let preview = try builder.previewArguments(for: profile())
        let command = builder.shellCommand(executable: "/opt/homebrew/bin/sdl-freerdp", previewArguments: preview)
        XCTAssertTrue(command.hasPrefix("/opt/homebrew/bin/sdl-freerdp /v:192.168.50.198:3389 /u:leo '/p:********' '/t:Mac mini'"))
        XCTAssertEqual(try ShellWords.split(command).dropFirst(), ArraySlice(preview))
    }

    func testScrollDirectionGoesToEnvironmentNotArguments() throws {
        XCTAssertEqual(builder.environment(for: profile())["SOLEIL_SCROLL_DIRECTION"], "local")
        let reversed = profile { $0.experience.scrollDirection = .reversed }
        XCTAssertEqual(builder.environment(for: reversed)["SOLEIL_SCROLL_DIRECTION"], "flip")
        // Engines without the Soleil patch would reject an unknown option.
        XCTAssertFalse(try args(reversed).contains { $0.lowercased().contains("scroll") })
    }

    func testWholeScreenFullscreenGoesToEnvironment() throws {
        XCTAssertNil(builder.environment(for: profile())[FreeRDPArgBuilder.fullscreenAreaVariable])
        let whole = profile { $0.display.fullscreenArea = .wholeScreen }
        XCTAssertEqual(builder.environment(for: whole)[FreeRDPArgBuilder.fullscreenAreaVariable], "screen")
        let old = try JSONDecoder().decode(DisplayOptions.self, from: Data(#"{"windowMode":"fullscreen"}"#.utf8))
        XCTAssertEqual(old.fullscreenArea, .belowNotch)
    }

    func testMacShortcutSideGoesToEnvironment() throws {
        let left = profile { $0.experience.macShortcutChoice = .left }
        XCTAssertEqual(builder.environment(for: left)[FreeRDPArgBuilder.macShortcutsVariable], "left")
        let right = profile { $0.experience.macShortcutChoice = .right }
        XCTAssertEqual(builder.environment(for: right)[FreeRDPArgBuilder.macShortcutsVariable], "right")
        var off = profile { $0.experience.macShortcutChoice = .off }
        XCTAssertEqual(builder.environment(for: off)[FreeRDPArgBuilder.macShortcutsVariable], "0")
        XCTAssertFalse(off.experience.macShortcuts)
        off.experience.macShortcutChoice = .both
        XCTAssertEqual(builder.environment(for: off)[FreeRDPArgBuilder.macShortcutsVariable], "1")
        // Saved with the old switch: on means both sides, off stays off.
        let old = try JSONDecoder().decode(ExperienceOptions.self, from: Data(#"{"macShortcuts":true}"#.utf8))
        XCTAssertEqual(old.macShortcutChoice, .both)
        let oldOff = try JSONDecoder().decode(ExperienceOptions.self, from: Data(#"{"macShortcuts":false}"#.utf8))
        XCTAssertEqual(oldOff.macShortcutChoice, .off)
        // The side survives a round trip.
        let saved = try JSONEncoder().encode(left.experience)
        XCTAssertEqual(try JSONDecoder().decode(ExperienceOptions.self, from: saved).macShortcutChoice, .left)
    }

    func testPinchZoomGoesToEnvironmentAndDefaultsOn() throws {
        XCTAssertEqual(builder.environment(for: profile())[FreeRDPArgBuilder.pinchZoomVariable], "1")
        let off = profile { $0.experience.pinchZoom = false }
        XCTAssertEqual(builder.environment(for: off)[FreeRDPArgBuilder.pinchZoomVariable], "0")
        let mac = profile { $0.remote.system = .macOS }
        XCTAssertEqual(builder.environment(for: mac)[FreeRDPArgBuilder.pinchZoomVariable], "keys")
        // Saved before the setting existed: on.
        let old = try JSONDecoder().decode(ExperienceOptions.self, from: Data(#"{"macShortcuts":true}"#.utf8))
        XCTAssertTrue(old.pinchZoom)
    }

    func testMacShortcutsGoToEnvironment() throws {
        XCTAssertEqual(builder.environment(for: profile())[FreeRDPArgBuilder.macShortcutsVariable], "1")
        let off = profile { $0.experience.macShortcuts = false }
        XCTAssertEqual(builder.environment(for: off)[FreeRDPArgBuilder.macShortcutsVariable], "0")
        // A Mac server gets keys where they sit: no ⌘C → Ctrl+C, whatever the toggle says.
        let mac = profile { $0.remote.system = .macOS }
        XCTAssertEqual(builder.environment(for: mac)[FreeRDPArgBuilder.macShortcutsVariable], "0")
        let detected = profile {
            $0.tunnel.host = "mini.local"
            $0.recordDetectedSystem(.macOS, for: $0.tunnel.summary)
        }
        XCTAssertEqual(builder.environment(for: detected)[FreeRDPArgBuilder.macShortcutsVariable], "0")
        let windows = profile { $0.remote.system = .windows }
        XCTAssertEqual(builder.environment(for: windows)[FreeRDPArgBuilder.macShortcutsVariable], "1")
        XCTAssertFalse(try args(off).contains { $0.lowercased().contains("shortcut") })
        // Profiles saved before the setting existed keep the default (on).
        let decoded = try JSONDecoder().decode(ExperienceOptions.self, from: Data("{}".utf8))
        XCTAssertTrue(decoded.macShortcuts)
    }

    func testKeyboardModeGoesToEnvironmentNotArguments() throws {
        XCTAssertEqual(builder.environment(for: profile())[FreeRDPArgBuilder.keyboardModeVariable], "scancode")
        let text = profile { $0.experience.keyboardMode = .text }
        XCTAssertEqual(builder.environment(for: text)[FreeRDPArgBuilder.keyboardModeVariable], "text")
        XCTAssertFalse(try args(text).contains { $0.contains("keyboard-mode") })
    }

    func testUSKeyboardLayoutRequiresOptedInBundledTextMode() throws {
        let argument = "/kbd:layout:0x00000409"
        var p = profile { $0.experience.keyboardMode = .text }
        XCTAssertFalse(try args(p).contains(argument))

        p.experience.useUSKeyboardInTextMode = true
        XCTAssertTrue(try args(p).contains(argument))
        XCTAssertTrue(try builder.previewArguments(for: p).contains(argument))
        XCTAssertFalse(try FreeRDPArgBuilder(supportsTextMode: false).previewArguments(for: p).contains(argument))

        p.experience.keyboardMode = .scancode
        XCTAssertFalse(try args(p).contains(argument))
    }

    func testAnyManualKeyboardOptionTakesPriority() throws {
        for manual in ["/kbd:layout:0x0804", "/kbd:0x0804", "/kbd:remap:0x1e=0x30"] {
            let p = profile {
                $0.experience.keyboardMode = .text
                $0.experience.useUSKeyboardInTextMode = true
                $0.extraArguments = #"/d:"MY DOMAIN" "# + manual
            }
            XCTAssertEqual(try args(p).filter { FreeRDPArgBuilder.optionName(of: $0) == "kbd" }, [manual])
        }
    }

    func testPixelDensityIsPassedAsAnEngineEnvironmentSetting() throws {
        XCTAssertEqual(builder.environment(for: profile())[FreeRDPArgBuilder.pixelDensityVariable], "retina")
        let standard = profile { $0.display.pixelDensity = .standard }
        XCTAssertEqual(builder.environment(for: standard)[FreeRDPArgBuilder.pixelDensityVariable], "standard")
        XCTAssertFalse(try args(standard).contains { $0.contains("pixel-density") })
    }

    func testShellCommandPrefixesEnvironment() throws {
        let preview = try builder.previewArguments(for: profile())
        let command = builder.shellCommand(executable: "/x/sdl3-freerdp", previewArguments: preview,
                                           environment: ["SOLEIL_SCROLL_DIRECTION": "local", "A_FIRST": "a b"])
        XCTAssertTrue(command.hasPrefix("A_FIRST='a b' SOLEIL_SCROLL_DIRECTION=local /x/sdl3-freerdp /v:"))
    }

    func testScrollDirectionDecodingDefaultsToFollowMac() throws {
        let decoder = JSONDecoder()
        func direction(_ json: String) throws -> ExperienceOptions.ScrollDirection {
            try decoder.decode(ExperienceOptions.self, from: Data(json.utf8)).scrollDirection
        }
        XCTAssertEqual(try direction(#"{"clipboard":true}"#), .followMac)
        XCTAssertEqual(try direction(#"{"scrollDirection":"reversed"}"#), .reversed)
        XCTAssertEqual(try direction(#"{"scrollDirection":"sideways"}"#), .followMac)
    }

    func testStdinPayloadFormat() throws {
        let payload = try FreeRDPArgBuilder.stdinPayload(["/v:h:1", "/u:x", "/p:a b"])
        XCTAssertEqual(String(decoding: payload, as: UTF8.self), "/v:h:1\n/u:x\n/p:a b\n")
        XCTAssertThrowsError(try FreeRDPArgBuilder.stdinPayload(["/v:h", ""])) { error in
            XCTAssertEqual(error as? ArgumentError, .emptyValue(index: 1))
        }
    }

    func testOptionName() {
        XCTAssertEqual(FreeRDPArgBuilder.optionName(of: "/p:abc"), "p")
        XCTAssertEqual(FreeRDPArgBuilder.optionName(of: "+clipboard"), "clipboard")
        XCTAssertEqual(FreeRDPArgBuilder.optionName(of: "-sdl-connection-dialog"), "sdl-connection-dialog")
        XCTAssertNil(FreeRDPArgBuilder.optionName(of: "plain"))
    }
}
