import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A rectangle of the remote desktop, in remote pixels.
public struct RemoteRect: Equatable, Sendable {
    public let x: Int
    public let y: Int
    public let width: Int
    public let height: Int

    public init(x: Int, y: Int, width: Int, height: Int) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var json: MCPJSON {
        ["x": .number(Double(x)), "y": .number(Double(y)),
         "width": .number(Double(width)), "height": .number(Double(height))]
    }
}

/// How the pixels of one returned image map back to the remote desktop.
public struct CaptureGeometry: Equatable, Sendable {
    public let crop: RemoteRect
    public let imageWidth: Int
    public let imageHeight: Int

    public init(crop: RemoteRect, imageWidth: Int, imageHeight: Int) {
        self.crop = crop
        self.imageWidth = imageWidth
        self.imageHeight = imageHeight
    }

    /// The remote pixel under image pixel (x, y), using pixel centres; nil outside the image.
    public func remotePoint(x: Int, y: Int) -> (x: Int, y: Int)? {
        guard x >= 0, y >= 0, x < imageWidth, y < imageHeight else { return nil }
        let rx = min(crop.width - 1, Int(((Double(x) + 0.5) * Double(crop.width) / Double(imageWidth)).rounded(.down)))
        let ry = min(crop.height - 1, Int(((Double(y) + 0.5) * Double(crop.height) / Double(imageHeight)).rounded(.down)))
        return (crop.x + rx, crop.y + ry)
    }

    /// The image size for `crop` no wider than `maxWidth` nor taller than `maxHeight` (never enlarged).
    public static func fit(_ crop: RemoteRect, maxWidth: Int, maxHeight: Int) -> (width: Int, height: Int) {
        let scale = min(1, Double(maxWidth) / Double(crop.width), Double(maxHeight) / Double(crop.height))
        return (max(1, Int((Double(crop.width) * scale).rounded())), max(1, Int((Double(crop.height) * scale).rounded())))
    }

    /// The requested region clamped to the desktop; nil when nothing of it is on the desktop.
    public static func clamp(_ region: RemoteRect?, desktopWidth: Int, desktopHeight: Int) -> RemoteRect? {
        guard let region else { return RemoteRect(x: 0, y: 0, width: desktopWidth, height: desktopHeight) }
        let left = max(0, region.x), top = max(0, region.y)
        let right = min(desktopWidth, region.x + region.width), bottom = min(desktopHeight, region.y + region.height)
        guard right > left, bottom > top else { return nil }
        return RemoteRect(x: left, y: top, width: right - left, height: bottom - top)
    }
}

public enum CaptureImageFormat: String, Sendable {
    case jpeg, png

    public var mimeType: String { self == .jpeg ? "image/jpeg" : "image/png" }
    var type: UTType { self == .jpeg ? .jpeg : .png }
}

public enum CaptureImageError: Error, Equatable {
    case unreadable
    case sizeChanged
    case outsideDesktop
    case encodeFailed
}

/// Crops, scales and encodes the engine's BMP. Runs off the main thread.
public enum CaptureImage {
    public struct Encoded: Sendable {
        public let data: Data
        public let geometry: CaptureGeometry
        public let format: CaptureImageFormat
    }

    public static func encode(bmp: Data, desktopWidth: Int, desktopHeight: Int, region: RemoteRect?,
                              maxWidth: Int, maxHeight: Int, format: CaptureImageFormat,
                              quality: Double = 0.82) throws -> Encoded {
        guard let source = CGImageSourceCreateWithData(bmp as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw CaptureImageError.unreadable }
        guard image.width == desktopWidth, image.height == desktopHeight else { throw CaptureImageError.sizeChanged }
        guard let crop = CaptureGeometry.clamp(region, desktopWidth: desktopWidth, desktopHeight: desktopHeight),
              let cropped = image.cropping(to: CGRect(x: crop.x, y: crop.y, width: crop.width, height: crop.height))
        else { throw CaptureImageError.outsideDesktop }
        let size = CaptureGeometry.fit(crop, maxWidth: maxWidth, maxHeight: maxHeight)
        // Always redrawn opaque: the engine's 32-bit frame may carry a zero alpha byte.
        let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(data: nil, width: size.width, height: size.height, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: space,
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw CaptureImageError.encodeFailed
        }
        context.interpolationQuality = .high
        context.draw(cropped, in: CGRect(x: 0, y: 0, width: size.width, height: size.height))
        guard let output = context.makeImage() else { throw CaptureImageError.encodeFailed }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, format.type.identifier as CFString, 1, nil)
        else { throw CaptureImageError.encodeFailed }
        let options: [CFString: Any] = format == .jpeg ? [kCGImageDestinationLossyCompressionQuality: quality] : [:]
        CGImageDestinationAddImage(destination, output, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw CaptureImageError.encodeFailed }
        return Encoded(data: data as Data,
                       geometry: CaptureGeometry(crop: crop, imageWidth: size.width, imageHeight: size.height),
                       format: format)
    }
}

/// A desktop session the user shared with AI clients (read-only), until it expires or is revoked.
public struct AIShare: Equatable, Sendable {
    public let profileID: UUID
    /// The live session it was granted on: a new session (reconnect, quality restart) is not shared.
    public let liveID: UUID
    public let name: String
    public let system: String
    public let startedAt: Date
    public var expiresAt: Date
    /// The user allowed AI to operate this session (not only look at it).
    public var allowsControl: Bool
    /// The MCP connection the user approved to operate it; one at a time.
    public var controller: UInt64?
    public var controllerName: String?
    /// The engine grant AI input runs under; 0 while none (not approved yet, paused, stopped).
    public var grant: UInt64 = 0
    /// The user paused AI input (their own input in the session, or the bar's 暂停).
    public var paused = false

    public init(profileID: UUID, liveID: UUID, name: String, system: String, startedAt: Date, expiresAt: Date,
                allowsControl: Bool = false) {
        self.profileID = profileID
        self.liveID = liveID
        self.name = name
        self.system = system
        self.startedAt = startedAt
        self.expiresAt = expiresAt
        self.allowsControl = allowsControl
    }

    /// AI input may be sent right now by `connection`.
    public func canOperate(connection: UInt64) -> Bool {
        allowsControl && controller == connection && grant != 0 && !paused
    }

    /// What MCP clients call the session: opaque, and different for every live session.
    public var sessionID: String { liveID.uuidString.lowercased() }
}

/// A returned screenshot, kept so a later action can be checked against what the model saw.
public struct AICapture: Equatable, Sendable {
    public let id: String
    public let liveID: UUID
    public let layout: UInt64
    public let frame: UInt64
    public let geometry: CaptureGeometry
    public let capturedAt: Date

    public init(id: String, liveID: UUID, layout: UInt64, frame: UInt64, geometry: CaptureGeometry,
                capturedAt: Date) {
        self.id = id
        self.liveID = liveID
        self.layout = layout
        self.frame = frame
        self.geometry = geometry
        self.capturedAt = capturedAt
    }
}

/// Shares and captures. Pure bookkeeping; the app owns the timing and the UI.
public struct AIShareBook: Sendable {
    /// A share lasts until the user stops it or the session reconnects or ends.
    public static let noExpiry = Date.distantFuture
    public static let captureLifetime: TimeInterval = 10 * 60
    public static let maximumCaptures = 64

    public private(set) var shares: [UUID: AIShare] = [:]
    public private(set) var captures: [String: AICapture] = [:]

    public init() {}

    public mutating func share(_ share: AIShare) {
        revoke(share.profileID)
        shares[share.profileID] = share
    }

    @discardableResult
    public mutating func revoke(_ profileID: UUID) -> AIShare? {
        guard let removed = shares.removeValue(forKey: profileID) else { return nil }
        captures = captures.filter { $0.value.liveID != removed.liveID }
        return removed
    }

    /// Shares past their end, removed.
    public mutating func expire(now: Date) -> [AIShare] {
        let ended = shares.values.filter { $0.expiresAt <= now }
        for share in ended { revoke(share.profileID) }
        captures = captures.filter { now.timeIntervalSince($0.value.capturedAt) < Self.captureLifetime }
        return ended
    }

    public func active(now: Date) -> [AIShare] {
        shares.values.filter { $0.expiresAt > now }.sorted { $0.startedAt < $1.startedAt }
    }

    public func share(sessionID: String, now: Date) -> AIShare? {
        active(now: now).first { $0.sessionID == sessionID.lowercased() }
    }

    public mutating func record(_ capture: AICapture) {
        captures[capture.id] = capture
        if captures.count > Self.maximumCaptures,
           let oldest = captures.values.min(by: { $0.capturedAt < $1.capturedAt }) {
            captures[oldest.id] = nil
        }
    }

    public func capture(_ id: String) -> AICapture? { captures[id] }

    public mutating func update(_ profileID: UUID, _ change: (inout AIShare) -> Void) {
        guard var share = shares[profileID] else { return }
        change(&share)
        shares[profileID] = share
    }
}
