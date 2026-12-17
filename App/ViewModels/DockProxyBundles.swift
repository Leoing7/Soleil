import AppKit
import Darwin
import SoleilCore
import Security

enum DockProxyBundles {
    static let executableName = "SoleilDockProxy"
    static let profileKey = "SoleilRemoteDevice"
    static let programKey = "SoleilRemoteProgram"
    static let hostKey = "SoleilHostBundlePath"

    static var root: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appending(path: "Library/Application Support/Soleil/Dock", directoryHint: .isDirectory)
    }
    static var template: URL {
        Bundle.main.bundleURL.appending(path: "Contents/Helpers/\(executableName)")
    }

    struct Spec: Equatable, Sendable {
        let id: DockProxyIdentity
        let name: String
        let programID: UUID?
        let icon: Data?
    }

    struct Peer: Sendable {
        let programID: UUID?
        let pid: pid_t
    }

    struct Installed: Sendable {
        let spec: Spec
        let bundle: URL
    }

    static func installed(at root: URL) -> [Installed] {
        let files = FileManager.default
        let root = root.resolvingSymlinksInPath()
        let devices = (try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil,
                                                       options: [.skipsHiddenFiles])) ?? []
        return devices.flatMap { device -> [Installed] in
            guard UUID(uuidString: device.lastPathComponent) != nil, DockBundleSupport.isDirectory(device) else { return [] }
            let children = (try? files.contentsOfDirectory(at: device, includingPropertiesForKeys: nil,
                                                            options: [.skipsHiddenFiles])) ?? []
            return children.compactMap { bundle in
                guard bundle.pathExtension == "app", DockBundleSupport.isDirectory(bundle), let spec = readSpec(at: bundle),
                      spec.id.profileID.uuidString == device.lastPathComponent,
                      bundle.deletingPathExtension().lastPathComponent.hasSuffix("-" + spec.id.bundleID.suffix(16)),
                      DockBundleSupport.validSignature(bundle) else { return nil }
                return Installed(spec: spec, bundle: bundle)
            }
        }
    }

    static func managedBundle(of pid: pid_t, for identity: DockProxyIdentity) -> URL? {
        guard identity.isValid, let executable = DockProxyBinary.executablePath(for: pid),
              executable.lastPathComponent == executableName else { return nil }
        let bundle = executable.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let deviceRoot = root.resolvingSymlinksInPath().appending(path: identity.profileID.uuidString)
        guard bundle.deletingLastPathComponent().path == deviceRoot.path, bundle.pathExtension == "app",
              readSpec(at: bundle)?.id == identity else { return nil }
        return bundle
    }

    static func peer(_ pid: pid_t, for identity: DockProxyIdentity) -> Peer? {
        guard let bundle = managedBundle(of: pid, for: identity),
              let digest = DockProxyBinary.digest(of: template),
              DockProxyBinary.digest(of: executable(at: bundle)) == digest,
              matchesRunningCode(pid: pid, bundle: bundle)
        else { return nil }
        return Peer(programID: readSpec(at: bundle)?.programID, pid: pid)
    }

    static func snapshotLegacy(_ peers: [KnownProcess]) -> [pid_t: KnownProcess] {
        var legacy: [pid_t: KnownProcess] = [:]
        for peer in peers {
            guard let bundle = managedBundle(of: peer.pid, for: peer.id),
                  DockProxyBinary.digest(of: executable(at: bundle)) != nil,
                  DockBundleSupport.validSignature(bundle), matchesRunningCode(pid: peer.pid, bundle: bundle)
            else { continue }
            legacy[peer.pid] = peer
        }
        return legacy
    }

    struct KnownProcess: Sendable {
        let id: DockProxyIdentity
        let pid: pid_t
        let launchDate: Date
    }

    private static func executable(at bundle: URL) -> URL {
        bundle.appending(path: "Contents/MacOS/\(executableName)")
    }

    private static func readSpec(at bundle: URL) -> Spec? {
        guard let info = DockBundleSupport.plist(at: bundle), let bundleID = info["CFBundleIdentifier"] as? String,
              let id = (info[profileKey] as? String).flatMap(UUID.init(uuidString:)),
              info["CFBundleExecutable"] as? String == executableName,
              let name = info["CFBundleDisplayName"] as? String, !name.isEmpty, name.utf8.count <= 1024
        else { return nil }
        let identity = DockProxyIdentity(profileID: id, bundleID: bundleID)
        guard identity.isValid else { return nil }
        let image = (try? Data(contentsOf: bundle.appending(path: "Contents/Resources/RemoteApp.icns")))
            .flatMap { $0.count <= 1_048_576 ? $0 : nil }
        return Spec(id: identity, name: name,
                    programID: (info[programKey] as? String).flatMap(UUID.init(uuidString:)), icon: image)
    }

    private static func matchesRunningCode(pid: pid_t, bundle: URL) -> Bool {
        var guest: SecCode?
        var disk: SecStaticCode?
        var running: SecStaticCode?
        guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid: pid] as CFDictionary, [], &guest) == errSecSuccess,
              let guest, SecCodeCheckValidity(guest, [], nil) == errSecSuccess,
              SecCodeCopyStaticCode(guest, [], &running) == errSecSuccess, let running,
              SecStaticCodeCreateWithPath(bundle as CFURL, [], &disk) == errSecSuccess, let disk else { return false }
        var currentInfo: CFDictionary?
        var diskInfo: CFDictionary?
        guard SecCodeCopySigningInformation(running, SecCSFlags(rawValue: kSecCSSigningInformation), &currentInfo) == errSecSuccess,
              SecCodeCopySigningInformation(disk, SecCSFlags(rawValue: kSecCSSigningInformation), &diskInfo) == errSecSuccess,
              let runningHash = (currentInfo as? [String: Any])?[kSecCodeInfoUnique as String] as? Data,
              let signedHash = (diskInfo as? [String: Any])?[kSecCodeInfoUnique as String] as? Data
        else { return false }
        return runningHash == signedHash
    }

    static func materialize(_ spec: Spec, template: URL, root: URL, hostPath: String,
                            version: String = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1") throws -> URL {
        let files = FileManager.default
        let device = root.appending(path: spec.id.profileID.uuidString, directoryHint: .isDirectory)
        try files.createDirectory(at: device, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard spec.id.isValid, DockBundleSupport.isDirectory(device),
              root.resolvingSymlinksInPath().appending(path: spec.id.profileID.uuidString).path
                == device.resolvingSymlinksInPath().path,
              let digest = DockProxyBinary.digest(of: template) else { throw CocoaError(.fileWriteInvalidFileName) }
        let suffix = spec.id.bundleID.suffix(16)
        let name = String(String.UnicodeScalarView(spec.name.unicodeScalars
            .filter { !CharacterSet.controlCharacters.contains($0) && $0 != "/" && $0 != ":" && $0 != "\\" }
            .prefix(32))).trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: ".")))
        let existing = try files.contentsOfDirectory(at: device, includingPropertiesForKeys: nil,
                                                     options: [.skipsHiddenFiles]).first {
            $0.pathExtension == "app" && $0.deletingPathExtension().lastPathComponent.hasSuffix("-" + suffix)
                && DockBundleSupport.isDirectory($0) && readSpec(at: $0)?.id == spec.id
        }
        let label = name.isEmpty ? "RemoteApp" : name
        let target = existing ?? device.appending(path: "\(label)-\(suffix).app", directoryHint: .isDirectory)
        var expected: [String: Any] = [
            "CFBundleIdentifier": spec.id.bundleID, "CFBundleName": label,
            "CFBundleDisplayName": spec.name, "CFBundleExecutable": executableName,
            "CFBundlePackageType": "APPL", "CFBundleVersion": version, "CFBundleShortVersionString": "1.0",
            "NSHighResolutionCapable": true, profileKey: spec.id.profileID.uuidString, hostKey: hostPath
        ]
        if let program = spec.programID { expected[programKey] = program.uuidString }
        if spec.icon != nil { expected["CFBundleIconFile"] = "RemoteApp.icns" }
        if let existing, let oldPlist = DockBundleSupport.plist(at: existing),
           (oldPlist as NSDictionary).isEqual(to: expected),
           readSpec(at: existing)?.icon == spec.icon,
           DockProxyBinary.digest(of: executable(at: existing)) == digest, DockBundleSupport.validSignature(existing) {
            return existing
        }

        let staging = device.appending(path: ".\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? files.removeItem(at: staging) }
        let bundle = staging.appending(path: target.lastPathComponent, directoryHint: .isDirectory)
        let contents = bundle.appending(path: "Contents", directoryHint: .isDirectory)
        let macOS = contents.appending(path: "MacOS", directoryHint: .isDirectory)
        let resources = contents.appending(path: "Resources", directoryHint: .isDirectory)
        try files.createDirectory(at: macOS, withIntermediateDirectories: true)
        try files.createDirectory(at: resources, withIntermediateDirectories: true)
        let output = executable(at: bundle)
        try files.copyItem(at: template, to: output)
        if let icon = spec.icon { try icon.write(to: resources.appending(path: "RemoteApp.icns")) }
        let plistData = try PropertyListSerialization.data(fromPropertyList: expected, format: .xml, options: 0)
        try plistData.write(to: contents.appending(path: "Info.plist"))
        try DockBundleSupport.runCodesign(["--force", "--sign", "-", "--timestamp=none", bundle.path])
        guard DockBundleSupport.validSignature(bundle), DockProxyBinary.digest(of: output) == digest
        else { throw CocoaError(.fileReadCorruptFile) }

        if let existing {
            // The pre-signed Contents are swapped on the same volume. The outer bundle
            // keeps its inode and path, so existing Dock bookmarks survive the update.
            let live = existing.appending(path: "Contents", directoryHint: .isDirectory)
            guard DockBundleSupport.isDirectory(live) else { throw CocoaError(.fileWriteInvalidFileName) }
            try DockBundleSupport.swapContents(contents, with: live)
            guard DockBundleSupport.validSignature(existing) else {
                try DockBundleSupport.swapContents(contents, with: live)
                throw CocoaError(.fileReadCorruptFile)
            }
        } else {
            try files.moveItem(at: bundle, to: target)
        }
        return target
    }

    @MainActor
    static func icon(_ remote: RemoteAppWindowIcon?, scanned: Data?, deviceIcon: String) -> Data? {
        var image: NSImage?
        if let remote, let provider = CGDataProvider(data: remote.bgra as CFData),
           let cgImage = CGImage(width: remote.width, height: remote.height, bitsPerComponent: 8,
                                 bitsPerPixel: 32, bytesPerRow: remote.width * 4,
                                 space: CGColorSpaceCreateDeviceRGB(),
                                 bitmapInfo: CGBitmapInfo.byteOrder32Little.union(CGBitmapInfo(rawValue: CGImageAlphaInfo.first.rawValue)),
                                 provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) {
            image = NSImage(cgImage: cgImage, size: NSSize(width: remote.width, height: remote.height))
        }
        if image == nil, let scanned, scanned.count < 1_048_576 { image = NSImage(data: scanned) }
        if image == nil {
            image = NSImage(systemSymbolName: DeviceIconCatalog.icon(for: deviceIcon).symbol, accessibilityDescription: nil)
        }
        guard let image, image.size.width > 0, image.size.height > 0 else { return nil }
        return DockBundleSupport.icns(image)
    }
}
