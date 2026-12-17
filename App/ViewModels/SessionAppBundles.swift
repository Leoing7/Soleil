import AppKit
import CryptoKit
import SoleilCore
import OSLog

/// Serialization keeps a deletion from racing with publication of a partially prepared app.
/// No AppKit window, session credentials or network connection is needed here.
actor SessionAppBundles {
    static let executableName = "SoleilSession"
    static let logger = Logger(subsystem: "io.github.leoing7.soleil", category: "SessionDock")
    private let root: URL
    nonisolated let icons: SessionDockIconStore
    private let files = FileManager.default

    init(base: URL = ConnectionStore.defaultFileURL().deletingLastPathComponent()) {
        root = base.appending(path: "SessionBundles", directoryHint: .isDirectory)
        icons = SessionDockIconStore(base: base)
    }

    static func displayName(for profile: ConnectionProfile) -> String {
        for value in [profile.name, profile.host] {
            let clean = value.components(separatedBy: .controlCharacters.union(.newlines))
                .joined().trimmingCharacters(in: .whitespaces)
            if !clean.isEmpty { return clean }
        }
        return "Soleil Session"
    }

    private static func fileName(_ name: String, suffix: String) -> String {
        let safe = name.components(separatedBy: CharacterSet(charactersIn: "/:\\.")).joined(separator: "-")
            .trimmingCharacters(in: .whitespaces.union(CharacterSet(charactersIn: "-")))
        let label = String(safe.unicodeScalars.prefix(40))
        return "\(label.isEmpty ? "Session" : label)-\(suffix).app"
    }

    private struct Icon {
        let digest: String
        let image: NSImage?  // nil keeps the template's original multi-resolution Session.icns
    }

    private func icon(for profile: ConnectionProfile, template: URL) throws -> Icon {
        if let artwork = icons.load(for: profile), let image = artwork.image {
            return Icon(digest: Self.hash(artwork.png), image: image)
        }
        // Automatic, or a custom image missing on this Mac: the device's initial.
        if let image = SessionDockIconCatalog.monogramImage(for: profile),
           let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
           let pixels = cg.dataProvider?.data {
            return Icon(digest: Self.hash(pixels as Data), image: image)
        }
        let data = try Data(contentsOf: template.appending(path: "Contents/Resources/Session.icns"))
        guard data.starts(with: "icns".utf8) else { throw CocoaError(.fileReadCorruptFile) }
        return Icon(digest: Self.hash(data), image: nil)
    }

    private static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// stage_engine.sh produces a flat set of signed dylibs. Check the actual libraries too,
    /// since an ad-hoc signature alone doesn't bind a cached app to this installation.
    private func libraryDigest(_ directory: URL) throws -> Data {
        guard DockBundleSupport.isDirectory(directory) else { throw CocoaError(.fileReadNoSuchFile) }
        let entries = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "dylib" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
        guard !entries.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
        var digest = SHA256()
        for url in entries {
            let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard values.isRegularFile == true, values.isSymbolicLink == false else { throw CocoaError(.fileReadCorruptFile) }
            digest.update(data: Data(url.lastPathComponent.utf8))
            digest.update(data: Data(SHA256.hash(data: try Data(contentsOf: url, options: .mappedIfSafe))))
        }
        return Data(digest.finalize())
    }

    func executable(for profile: ConnectionProfile, fallback: URL) -> URL {
        let template = fallback.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        do {
            return try prepare(for: profile, templateApp: template)
        } catch {
            Self.logger.error("Using original session engine after Dock preparation failed: \(error.localizedDescription, privacy: .private)")
            return fallback
        }
    }

    func prepare(for profile: ConnectionProfile, templateApp: URL) throws -> URL {
        try Task.checkCancellation()
        guard var info = DockBundleSupport.plist(at: templateApp),
              let sourceName = info["CFBundleExecutable"] as? String,
              [EngineLocator.helperExecutableName, Self.executableName].contains(sourceName),
              let binary = DockProxyBinary.inspect(templateApp.appending(path: "Contents/MacOS/" + sourceName),
                                                   forSession: true) else { throw CocoaError(.executableLoad) }
        let libraries = binary.rpathPatch == nil
            ? templateApp.appending(path: "Contents/Frameworks")
            : templateApp.deletingLastPathComponent().deletingLastPathComponent().appending(path: "Frameworks")
        let libraryHash = try libraryDigest(libraries)
        let name = Self.displayName(for: profile)
        // Imported UUIDs can differ only in their last digits.
        let suffix = String(Self.hash(Data(profile.id.uuidString.utf8)).prefix(16))
        let icon = try icon(for: profile, template: templateApp)
        info["CFBundleIdentifier"] = "io.github.leoing7.soleil.session." + suffix
        info["CFBundleDisplayName"] = name
        info["CFBundleName"] = name
        info["CFBundleExecutable"] = Self.executableName
        info["CFBundleIconFile"] = "Session"
        info["LSUIElement"] = false
        info["NSHighResolutionCapable"] = true
        info["SoleilEngineDigest"] = Self.hash(Data(binary.digest) + libraryHash)
        info["SoleilIconDigest"] = icon.digest

        let device = root.appending(path: profile.id.uuidString, directoryHint: .isDirectory)
        try DockBundleSupport.privateDirectory(root)
        try DockBundleSupport.privateDirectory(device)
        let target = device.appending(path: Self.fileName(name, suffix: suffix), directoryHint: .isDirectory)
        let executablePath = "Contents/MacOS/" + Self.executableName
        let output = target.appending(path: executablePath)

        func matches(_ bundle: URL) -> Bool {
            let executable = bundle.appending(path: executablePath)
            return DockBundleSupport.isDirectory(bundle)
                && DockBundleSupport.isDirectory(bundle.appending(path: "Contents"))
                && DockBundleSupport.plist(at: bundle).map { ($0 as NSDictionary).isEqual(to: info) } == true
                && files.isExecutableFile(atPath: executable.path)
                && DockProxyBinary.digest(of: executable) == binary.digest
                && (try? libraryDigest(bundle.appending(path: "Contents/Frameworks"))) == libraryHash
                && DockBundleSupport.validSignature(bundle)
        }

        if !matches(target) {
            let staging = device.appending(path: ".\(UUID().uuidString).app", directoryHint: .isDirectory)
            defer { try? files.removeItem(at: staging) }
            // FileManager uses CoW clones on same-volume APFS. Preserve dylib signatures
            // and @loader_path; only relocate and re-sign the private helper copy.
            try files.copyItem(at: templateApp, to: staging)
            let stagedExecutable = staging.appending(path: executablePath)
            if sourceName != Self.executableName {
                try files.moveItem(at: staging.appending(path: "Contents/MacOS/" + sourceName), to: stagedExecutable)
            }
            if binary.rpathPatch != nil {
                try files.copyItem(at: libraries, to: staging.appending(path: "Contents/Frameworks"))
                try binary.relocate(stagedExecutable)
            }
            if let image = icon.image {
                guard let data = DockBundleSupport.icns(image, include512: true) else { throw CocoaError(.fileWriteUnknown) }
                try data.write(to: staging.appending(path: "Contents/Resources/Session.icns"), options: .atomic)
            }
            let plist = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
            try plist.write(to: staging.appending(path: "Contents/Info.plist"), options: .atomic)
            try DockBundleSupport.runCodesign(["--force", "--sign", "-", "--timestamp=none", staging.path])
            guard matches(staging) else { throw CocoaError(.fileReadCorruptFile) }
            try Task.checkCancellation()
            if files.fileExists(atPath: target.path) {
                guard DockBundleSupport.isDirectory(target) else { throw CocoaError(.fileWriteNoPermission) }
                try DockBundleSupport.swapContents(staging, with: target)
            } else {
                try files.moveItem(at: staging, to: target)
            }
        }
        // Publish the signed replacement first. A failed rename never discards the old app.
        let current = try target.resourceValues(forKeys: [.fileResourceIdentifierKey]).fileResourceIdentifier
        for old in try files.contentsOfDirectory(at: device, includingPropertiesForKeys: [.fileResourceIdentifierKey])
            where old.lastPathComponent.hasSuffix("-\(suffix).app") && old.lastPathComponent != target.lastPathComponent
            && DockBundleSupport.isDirectory(old) {
            // A case-only edit can still point at the same directory on APFS.
            if let current, current.isEqual(try old.resourceValues(forKeys: [.fileResourceIdentifierKey]).fileResourceIdentifier) {
                continue
            }
            try? files.removeItem(at: old)
        }
        return output
    }

    func remove(for id: UUID) {
        do {
            try icons.remove(for: id)
        } catch {
            Self.logger.error("Could not remove the custom session icon: \(error.localizedDescription, privacy: .private)")
        }
        guard DockBundleSupport.isDirectory(root) else { return }
        let device = root.appending(path: id.uuidString, directoryHint: .isDirectory)
        guard DockBundleSupport.isDirectory(device) else { return }
        do {
            try files.removeItem(at: device)
        } catch {
            Self.logger.error("Could not remove the session app: \(error.localizedDescription, privacy: .private)")
        }
    }
}
