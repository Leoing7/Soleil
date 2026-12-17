import AppKit
import ImageIO
import SoleilCore
import UniformTypeIdentifiers
import XCTest

/// Hostless tests. The staged engine is used only for local package checks (/version).
final class SessionDockTests: XCTestCase {
    private var directory: URL!
    private var store: SessionDockIconStore { SessionDockIconStore(base: directory) }
    private var template: URL {
        Bundle(for: SessionDockTests.self).resourceURL!.appending(path: "engine.noindex/Helpers/SoleilSession.app")
    }

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appending(path: "Soleil-\(UUID().uuidString).noindex")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: directory)
    }

    private func fixture(_ type: NSBitmapImageRep.FileType = .png, width: Int = 640) throws -> URL {
        let rep = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: 80,
                                               bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false,
                                               colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        memset(rep.bitmapData!, type == .png ? 100 : 220, rep.bytesPerRow * rep.pixelsHigh)
        let url = directory.appending(path: UUID().uuidString)
        try XCTUnwrap(rep.representation(using: type, properties: [:])).write(to: url)
        return url
    }

    private func profile() -> ConnectionProfile {
        var profile = ConnectionProfile(name: "书房", host: "local.example")
        profile.dockIcon = .custom(for: profile.id)
        return profile
    }

    func testPreviewSaveCancelReplaceAndClear() throws {
        var device = profile()
        let url = store.file(for: device.id)
        let png = try SessionDockIconStore.prepare(fixture())
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.directory.path))
        try store.commit(png, to: &device, replacing: .automatic)
        XCTAssertNotNil(device.modifiedAt)
        XCTAssertEqual(url.lastPathComponent, device.id.uuidString + ".png")
        for (item, mode) in [(store.directory, 0o700), (url, 0o600)] {
            XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: item.path)[.posixPermissions] as? Int, mode)
        }
        let jpeg = try SessionDockIconStore.prepare(fixture(.jpeg))
        // Dismissing the editor at this point leaves the PNG in place.
        XCTAssertEqual(store.load(for: device)?.png, png.png)
        XCTAssertNotEqual(png.png, jpeg.png)
        let original = device.dockIcon
        device.modifiedAt = .distantPast
        try store.commit(jpeg, to: &device, replacing: original)
        XCTAssertGreaterThan(try XCTUnwrap(device.modifiedAt), .distantPast)
        XCTAssertEqual(store.load(for: device)?.png, jpeg.png)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: store.directory.path), [url.lastPathComponent])
        for data in [png.png, jpeg.png, try SessionDockIconStore.prepare(fixture(.tiff)).png] {
            XCTAssertTrue(data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]))
            let rep = try XCTUnwrap(NSBitmapImageRep(data: data))
            XCTAssertEqual(rep.pixelsWide, 512)
            XCTAssertEqual(rep.pixelsHigh, 512)
            XCTAssertEqual(rep.colorAt(x: 256, y: 256)?.alphaComponent, 1)
            XCTAssertLessThan(try XCTUnwrap(rep.colorAt(x: 0, y: 0)?.alphaComponent), 0.05)
        }
        device.dockIcon = .automatic
        try store.commit(jpeg, to: &device, replacing: original)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        try store.remove(for: device.id)
        XCTAssertNil(store.load(for: device))
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testImageLimitsCorruptionAndForeignReferences() throws {
        let url = try fixture()
        let valid = try Data(contentsOf: url)
        var damaged = valid
        damaged[damaged.count - 16] ^= 0xff
        let cutJPEG = try Data(contentsOf: fixture(.jpeg)).dropLast(2)
        for bad in [Data(), Data("not an image".utf8), Data(valid.prefix(valid.count / 2)), damaged, Data(cutJPEG)] {
            try bad.write(to: url)
            XCTAssertThrowsError(try SessionDockIconStore.prepare(url))
        }
        try Data(count: SessionDockIconStore.maxBytes + 1).write(to: url)
        XCTAssertThrowsError(try SessionDockIconStore.prepare(url)) {
            XCTAssertEqual($0 as? SessionDockIconStore.ImportError, .fileSize)
        }
        XCTAssertThrowsError(try SessionDockIconStore.prepare(fixture(width: 8193))) {
            XCTAssertEqual($0 as? SessionDockIconStore.ImportError, .dimensions)
        }
        let device = profile()
        try store.save(SessionDockIconStore.prepare(fixture()), for: device.id)
        var second = profile()
        second.dockIcon = device.dockIcon
        XCTAssertNil(store.load(for: second))
        second.dockIcon = .custom("../\(store.file(for: device.id).lastPathComponent)")
        XCTAssertNil(store.load(for: second))
        try FileManager.default.createSymbolicLink(at: store.file(for: second.id), withDestinationURL: store.file(for: device.id))
        second.dockIcon = .custom(for: second.id)
        XCTAssertNil(store.load(for: second))
        try store.remove(for: second.id)
        XCTAssertNotNil(store.load(for: device))
    }

    func testNameFallback() {
        XCTAssertEqual(SessionAppBundles.displayName(for: ConnectionProfile(name: "\n\t ", host: "desk")), "desk")
        XCTAssertEqual(SessionAppBundles.displayName(for: ConnectionProfile()), "Soleil Session")
    }

    func testHEICAndWebP() throws {
        let heic = directory.appending(path: "input.heic")
        let image = try XCTUnwrap(NSBitmapImageRep(data: Data(contentsOf: fixture()))?.cgImage)
        let sink = try XCTUnwrap(CGImageDestinationCreateWithURL(heic as CFURL, UTType.heic.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(sink, image, nil)
        XCTAssertTrue(CGImageDestinationFinalize(sink))
        let webp = directory.appending(path: "input.webp")
        // A 2×2 solid grey lossless WebP. ImageIO on macOS reads but does not write WebP.
        try Data([
            0x52, 0x49, 0x46, 0x46, 0x1e, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
            0x56, 0x50, 0x38, 0x4c, 0x11, 0x00, 0x00, 0x00, 0x2f, 0x01, 0x40, 0x00,
            0x00, 0x07, 0x50, 0xa9, 0x4a, 0x55, 0xaa, 0xff, 0x81, 0x88, 0xe8, 0x7f,
            0x00, 0x00
        ]).write(to: webp)
        for url in [heic, webp] {
            let icon = try SessionDockIconStore.prepare(url)
            XCTAssertEqual(NSBitmapImageRep(data: icon.png)?.pixelsWide, 512)
        }
    }

    func testMonogramIconsFollowInitialAndColour() throws {
        func pixels(_ image: NSImage?) throws -> Data {
            let cg = try XCTUnwrap(image?.cgImage(forProposedRect: nil, context: nil, hints: nil))
            XCTAssertEqual(cg.width, 512)
            XCTAssertEqual(cg.height, 512)
            return try XCTUnwrap(cg.dataProvider?.data as Data?)
        }
        let study = try pixels(SessionDockIconCatalog.monogramImage(glyph: "书", color: .sky))
        XCTAssertEqual(study, try pixels(SessionDockIconCatalog.monogramImage(glyph: "书", color: .sky)))
        XCTAssertNotEqual(study, try pixels(SessionDockIconCatalog.monogramImage(glyph: "D", color: .sky)))
        XCTAssertNotEqual(study, try pixels(SessionDockIconCatalog.monogramImage(glyph: "书", color: .amber)))
        var device = profile()
        device.avatarColor = .sky
        XCTAssertEqual(try pixels(SessionDockIconCatalog.monogramImage(for: device)), study)
    }

    private func bundle(_ executable: URL) -> URL {
        executable.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    private func inode(_ url: URL) throws -> UInt64 {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        return try XCTUnwrap(attributes[.systemFileNumber] as? UInt64)
    }

    private func command(_ executable: URL, _ arguments: [String]) throws -> String {
        let task = Process()
        task.executableURL = executable
        task.arguments = arguments
        task.environment = ["HOME": directory.path]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = pipe
        try task.run()
        let result = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        task.waitUntilExit()
        XCTAssertEqual(task.terminationStatus, 0, result)
        return result
    }

    func testSelfContainedSignedBundleAndNames() async throws {
        let apps = SessionAppBundles(base: directory)
        var device = profile()
        device.id = try XCTUnwrap(UUID(uuidString: "00000000-0000-4000-8000-000000000001"))
        device.dockIcon = .custom(for: device.id)
        device.name = "  ../办公室:机房\\Mac\n🖥️\u{7}  "
        let engine = try await apps.prepare(for: device, templateApp: template)
        let app = bundle(engine)
        let expected = directory.appending(path: "SessionBundles/\(device.id.uuidString)")
        XCTAssertEqual(app.deletingLastPathComponent().path, expected.path)
        for bad in ["/", ":", "..", "\\", "\n"] { XCTAssertFalse(app.lastPathComponent.contains(bad)) }
        let info = try XCTUnwrap(DockBundleSupport.plist(at: app))
        for key in ["CFBundleName", "CFBundleDisplayName"] {
            XCTAssertEqual(info[key] as? String, "../办公室:机房\\Mac🖥️")
        }
        let source = try XCTUnwrap(DockBundleSupport.plist(at: template))
        XCTAssertEqual(source["CFBundleExecutable"] as? String, EngineLocator.helperExecutableName)
        XCTAssertTrue(DockBundleSupport.validSignature(template))
        for key in ["NSCameraUsageDescription", "NSMicrophoneUsageDescription", "NSLocalNetworkUsageDescription",
                    "LSApplicationCategoryType", "FreeRDPCommit"] {
            XCTAssertEqual(info[key] as? String, try XCTUnwrap(source[key] as? String))
        }
        XCTAssertEqual(info["CFBundleIconFile"] as? String, "Session")
        XCTAssertEqual(info["CFBundleExecutable"] as? String, "SoleilSession")
        XCTAssertEqual(info["LSUIElement"] as? Bool, false)
        XCTAssertEqual(info["NSHighResolutionCapable"] as? Bool, true)
        XCTAssertTrue(try XCTUnwrap(info["CFBundleIdentifier"] as? String).hasPrefix("io.github.leoing7.soleil.session."))
        let icon = app.appending(path: "Contents/Resources/Session.icns")
        // The automatic icon is the device's initial, not the helper's own icon.
        let generated = try Data(contentsOf: icon)
        XCTAssertTrue(generated.starts(with: "icns".utf8))
        XCTAssertNotNil(NSImage(data: generated))
        XCTAssertNotEqual(generated, try Data(contentsOf: template.appending(path: "Contents/Resources/Session.icns")))
        for key in ["SoleilEngineDigest", "SoleilIconDigest"] {
            XCTAssertEqual((info[key] as? String)?.count, 64)
        }
        XCTAssertTrue(DockBundleSupport.isDirectory(app.appending(path: "Contents/Frameworks")))
        _ = try command(URL(fileURLWithPath: "/usr/bin/codesign"), ["--verify", "--deep", "--strict", app.path])
        XCTAssertTrue(try command(engine, ["/version"]).contains("FreeRDP version"))
        var second = device
        second.id = try XCTUnwrap(UUID(uuidString: "00000000-0000-4000-8000-000000000002"))
        second.dockIcon = .automatic
        let other = try await apps.prepare(for: second, templateApp: template)
        XCTAssertNotEqual(DockBundleSupport.plist(at: bundle(other))?["CFBundleIdentifier"] as? String,
                          info["CFBundleIdentifier"] as? String)
    }

    func testEngineDependencyChangeInvalidatesCache() async throws {
        let apps = SessionAppBundles(base: directory)
        let device = ConnectionProfile(name: "server")
        let helpers = directory.appending(path: "source/Helpers")
        try FileManager.default.createDirectory(at: helpers, withIntermediateDirectories: true)
        let source = helpers.appending(path: template.lastPathComponent)
        try FileManager.default.copyItem(at: template, to: source)
        let frameworks = directory.appending(path: "source/Frameworks")
        try FileManager.default.copyItem(at: template.deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "Frameworks"), to: frameworks)
        let first = try await apps.prepare(for: device, templateApp: source)
        let original = try inode(first)
        let hash = DockBundleSupport.plist(at: bundle(first))?["SoleilEngineDigest"] as? String
        let library = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: frameworks,
            includingPropertiesForKeys: nil).first { $0.pathExtension == "dylib" })
        try FileManager.default.copyItem(at: library, to: frameworks.appending(path: "new.dylib"))
        let second = try await apps.prepare(for: device, templateApp: source)
        XCTAssertNotEqual(original, try inode(second))
        XCTAssertNotEqual(hash, DockBundleSupport.plist(at: bundle(second))?["SoleilEngineDigest"] as? String)
    }

    @MainActor
    func testLibraryCopiesAndDeletesOnlyThatHostsFiles() async throws {
        let database = ConnectionStore(fileURL: directory.appending(path: "connections.json"))
        let library = DeviceListViewModel(store: database)
        let original = profile()
        let artwork = try SessionDockIconStore.prepare(fixture())
        try store.save(artwork, for: original.id)
        library.add(original)
        let other = try XCTUnwrap(library.duplicate(id: original.id))
        XCTAssertEqual(store.load(for: other)?.png, artwork.png)
        let engine = try await library.sessionBundles.prepare(for: original, templateApp: template)
        let deviceDirectory = bundle(engine).deletingLastPathComponent()
        library.delete(id: original.id)
        for _ in 0..<100 where FileManager.default.fileExists(atPath: deviceDirectory.path) {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: deviceDirectory.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.file(for: original.id).path))
        XCTAssertEqual(store.load(for: other)?.png, artwork.png)
        XCTAssertEqual(try database.load().map(\.id), [other.id])
        var changed = other
        changed.dockIcon = .automatic
        changed.modifiedAt = Date().addingTimeInterval(60)
        XCTAssertTrue(library.merge(ConnectionLibrary(profiles: [changed])))
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.file(for: other.id).path))
    }

    func testIconsCacheRenameReplaceRepairAndDelete() async throws {
        let apps = SessionAppBundles(base: directory)
        var device = profile()
        let artwork = try SessionDockIconStore.prepare(fixture())
        try store.save(artwork, for: device.id)
        let first = try await apps.prepare(for: device, templateApp: template)
        let app = bundle(first)
        let icon = app.appending(path: "Contents/Resources/Session.icns")
        let custom = try Data(contentsOf: icon)
        XCTAssertTrue(custom.starts(with: "icns".utf8))
        XCTAssertNotNil(NSImage(data: custom))
        XCTAssertNoThrow(try SessionDockIconStore.prepare(icon))
        let firstInode = try inode(first)
        let hit = try await apps.prepare(for: device, templateApp: template)
        XCTAssertEqual(hit, first)
        XCTAssertEqual(try inode(hit), firstInode)
        try store.save(SessionDockIconStore.prepare(fixture(.jpeg)), for: device.id)
        let replaced = try await apps.prepare(for: device, templateApp: template)
        XCTAssertNotEqual(try inode(replaced), firstInode)
        XCTAssertNotEqual(try Data(contentsOf: icon), custom)
        device.dockIcon = .automatic
        let automatic = try await apps.prepare(for: device, templateApp: template)
        let automaticBytes = try Data(contentsOf: icon)
        XCTAssertNotEqual(automaticBytes, custom)
        XCTAssertNotEqual(automaticBytes, try Data(contentsOf: template.appending(path: "Contents/Resources/Session.icns")))
        let automaticInode = try inode(automatic)
        let sameAutomatic = try await apps.prepare(for: device, templateApp: template)
        XCTAssertEqual(try inode(sameAutomatic), automaticInode)
        try Data("damaged".utf8).write(to: icon)
        let repaired = try await apps.prepare(for: device, templateApp: template)
        XCTAssertNotEqual(try inode(repaired), automaticInode)
        XCTAssertEqual(try Data(contentsOf: icon), automaticBytes)
        device.name = "家用 Mac"
        let renamed = try await apps.prepare(for: device, templateApp: template)
        XCTAssertNotEqual(renamed, first)
        XCTAssertFalse(FileManager.default.fileExists(atPath: app.path))
        let parent = bundle(renamed).deletingLastPathComponent()
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parent.path), [bundle(renamed).lastPathComponent])
        XCTAssertEqual(DockBundleSupport.plist(at: bundle(renamed))?["CFBundleName"] as? String, device.name)
        await apps.remove(for: device.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: parent.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.file(for: device.id).path))
    }

    func testUnavailableTemplateReturnsOriginalURL() async {
        let fallback = directory.appending(path: "Helpers/Missing.app/Contents/MacOS/sdl3-freerdp")
        let value = await SessionAppBundles(base: directory).executable(for: profile(), fallback: fallback)
        XCTAssertEqual(value, fallback)
    }
}
