import AppKit
import Darwin
import Security

/// Operations shared by RemoteApp proxies and per-device session apps.
enum DockBundleSupport {
    static func privateDirectory(_ directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw CocoaError(.fileWriteNoPermission) }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == geteuid(), fchmod(fd, 0o700) == 0 else {
            throw CocoaError(.fileWriteNoPermission)
        }
    }

    static func plist(at bundle: URL) -> [String: Any]? {
        guard let bytes = try? Data(contentsOf: bundle.appending(path: "Contents/Info.plist")),
              bytes.count <= 32768 else { return nil }
        return (try? PropertyListSerialization.propertyList(from: bytes, format: nil)) as? [String: Any]
    }

    static func isDirectory(_ url: URL) -> Bool {
        guard let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else { return false }
        return values.isDirectory == true && values.isSymbolicLink == false
    }

    static func validSignature(_ bundle: URL) -> Bool {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(bundle as CFURL, [], &code) == errSecSuccess, let code else { return false }
        return SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate), nil) == errSecSuccess
    }

    static func swapContents(_ staged: URL, with live: URL) throws {
        let result = staged.path.withCString { source in
            live.path.withCString { destination in
                renamex_np(source, destination, UInt32(RENAME_SWAP))
            }
        }
        guard result == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }

    static func runCodesign(_ arguments: [String]) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw CocoaError(.executableLoad) }
    }

    static func icns(_ image: NSImage, include512: Bool = false) -> Data? {
        var sizes = [("ic07", 128), ("ic08", 256)]
        if include512 { sizes.append(("ic09", 512)) }
        var chunks = Data()
        for (entry, size) in sizes {
            guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
                                                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
                  let context = NSGraphicsContext(bitmapImageRep: bitmap) else { continue }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = context
            context.imageInterpolation = NSImageInterpolation.high
            let edge = CGFloat(size)
            let scale = min(edge / image.size.width, edge / image.size.height)
            let width = image.size.width * scale
            let height = image.size.height * scale
            image.draw(in: NSRect(x: (edge - width) / 2, y: (edge - height) / 2, width: width, height: height),
                       from: .zero, operation: .sourceOver, fraction: 1)
            NSGraphicsContext.restoreGraphicsState()
            guard let png = bitmap.representation(using: .png, properties: [:]) else { continue }
            chunks.append(Data(entry.utf8))
            appendSize(png.count + 8, to: &chunks)
            chunks.append(png)
        }
        guard !chunks.isEmpty else { return nil }
        var icns = Data("icns".utf8)
        appendSize(chunks.count + 8, to: &icns)
        icns.append(chunks)
        return icns
    }

    private static func appendSize(_ size: Int, to data: inout Data) {
        var bigEndian = UInt32(size).bigEndian
        withUnsafeBytes(of: &bigEndian) { data.append(contentsOf: $0) }
    }
}
