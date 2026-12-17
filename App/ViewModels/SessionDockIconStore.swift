import AppKit
import Darwin
import ImageIO
import SoleilCore
import UniformTypeIdentifiers
import zlib

struct SessionDockIconStore: Sendable {
    struct Artwork: Sendable {
        let png: Data
        fileprivate init(png: Data) { self.png = png }
        var image: NSImage? { NSImage(data: png) }
    }

    enum ImportError: LocalizedError {
        case fileSize, dimensions, invalid

        var errorDescription: String? {
            switch self {
            case .fileSize: "图片不能超过 10 MB。"
            case .dimensions: "图片的宽和高都不能超过 8192 像素。"
            case .invalid: "无法读取图片，请选择完整的 PNG、JPEG、HEIC、ICNS、TIFF 或 WebP 文件。"
            }
        }
    }

    static let maxBytes = 10 * 1024 * 1024
    static let supportedTypes: [UTType] = [.png, .jpeg, .heic, .icns, .tiff, .webP]
    let directory: URL

    init(base: URL = ConnectionStore.defaultFileURL().deletingLastPathComponent()) {
        directory = base.appending(path: "SessionIcons", directoryHint: .isDirectory)
    }

    func file(for id: UUID) -> URL { directory.appending(path: id.uuidString + ".png") }

    /// Read a bounded snapshot. ImageIO inspects the same bytes that it will decode.
    private static func read(_ url: URL) throws -> Data {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw ImportError.invalid }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { throw ImportError.invalid }
        guard info.st_size <= maxBytes else { throw ImportError.fileSize }
        guard let data = try handle.read(upToCount: maxBytes + 1), data.count == info.st_size else {
            throw ImportError.invalid
        }
        return data
    }

    /// ImageIO sometimes returns a complete thumbnail for a truncated PNG or JPEG.
    /// Validate PNG chunk boundaries and checksums before accepting that preview.
    private static func complete(_ data: Data, type: UTType) -> Bool {
        if type == .jpeg { return data.suffix(2).elementsEqual([0xff, 0xd9]) }
        guard type == .png else { return true }
        return data.withUnsafeBytes { bytes in
            func word(_ offset: Int) -> UInt32 {
                bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self).bigEndian
            }
            var offset = 8 // signature already verified by ImageIO
            while offset + 12 <= bytes.count {
                let length = Int(word(offset))
                let end = offset + length + 12
                guard end <= bytes.count else { return false }
                let chunk = bytes.baseAddress!.advanced(by: offset + 4).assumingMemoryBound(to: UInt8.self)
                guard crc32(0, chunk, UInt32(length + 4)) == word(end - 4) else { return false }
                if word(offset + 4) == 0x49454e44 { return length == 0 && end == bytes.count } // IEND
                offset = end
            }
            return false
        }
    }

    /// Preparing a preview is deliberately independent of the on-disk icon.
    static func prepare(_ url: URL) throws -> Artwork {
        let data = try read(url)
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let identifier = CGImageSourceGetType(source), let type = UTType(identifier as String),
              supportedTypes.contains(type),
              complete(data, type: type),
              CGImageSourceGetStatus(source) == .statusComplete,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else { throw ImportError.invalid }
        guard (1...8192).contains(width), (1...8192).contains(height) else { throw ImportError.dimensions }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1024,
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
              let masked = SessionDockIconCatalog.squircleMaskedImage(from: NSImage(cgImage: thumb, size: .zero),
                                                                     pixelSize: 512),
              let image = masked.cgImage(forProposedRect: nil, context: nil, hints: nil),
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
        else { throw ImportError.invalid }
        return Artwork(png: png)
    }

    func load(for profile: ConnectionProfile) -> Artwork? {
        // Imported filenames never get appended to a path or looked up under a different device.
        guard profile.dockIcon == .custom(for: profile.id),
              DockBundleSupport.isDirectory(directory),
              let data = try? Self.read(file(for: profile.id)),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) as String? == UTType.png.identifier,
              Self.complete(data, type: .png),
              CGImageSourceGetStatus(source) == .statusComplete,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              properties[kCGImagePropertyPixelWidth] as? Int == 512,
              properties[kCGImagePropertyPixelHeight] as? Int == 512,
              CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) != nil,
              CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { return nil }
        return Artwork(png: data)
    }

    func save(_ artwork: Artwork, for id: UUID) throws {
        try DockBundleSupport.privateDirectory(directory)
        let temporary = directory.appending(path: "." + UUID().uuidString)
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw CocoaError(.fileWriteNoPermission) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { unlink(temporary.path) }
        try handle.write(contentsOf: artwork.png)
        try handle.close()
        guard rename(temporary.path, file(for: id).path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    /// Called only by the editor's save actions, including "save and scan".
    func commit(_ pending: Artwork?, to profile: inout ConnectionProfile, replacing original: SessionDockIcon) throws {
        if case .custom = profile.dockIcon {
            guard let pending else { return }
            try save(pending, for: profile.id)
            profile.dockIcon = .custom(for: profile.id)
            // The filename is unchanged when replacing an existing custom image.
            profile.modifiedAt = Date()
        } else if case .custom = original {
            try remove(for: profile.id)
        }
    }

    func remove(for id: UUID) throws {
        guard FileManager.default.fileExists(atPath: directory.path) else { return }
        guard DockBundleSupport.isDirectory(directory) else { throw CocoaError(.fileWriteNoPermission) }
        if unlink(file(for: id).path) != 0, errno != ENOENT { throw CocoaError(.fileWriteNoPermission) }
    }
}
