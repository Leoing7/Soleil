import AppKit
import CoreGraphics
import CoreText
import SoleilCore

/// Dock icons for individual remote desktop sessions: by default the device's initial
/// (`SessionDockMonogram`) on its badge colour, otherwise an image the user uploaded.
enum SessionDockIconCatalog {
    /// The automatic icon of a device, drawn from its name (else address) and badge colour.
    static func monogramImage(for profile: ConnectionProfile, pixelSize: Int = 512) -> NSImage? {
        monogramImage(glyph: SessionDockMonogram.glyph(for: profile), color: profile.effectiveAvatarColor,
                      pixelSize: pixelSize)
    }

    static func monogramImage(glyph: String, color: AvatarColor, pixelSize: Int = 512) -> NSImage? {
        guard pixelSize > 0, let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: pixelSize, height: pixelSize, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: colorSpace,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let size = CGFloat(pixelSize)
        let inset = size * 0.084
        let iconRect = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
        let squircle = continuousSquirclePath(in: iconRect, radius: iconRect.width * 0.225)
        func cg(_ rgb: UInt32) -> CGColor {
            CGColor(srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255, green: CGFloat((rgb >> 8) & 0xFF) / 255,
                    blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
        }

        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -size * 0.022), blur: size * 0.042,
                      color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.34))
        ctx.setFillColor(cg(color.rgb.deep))
        ctx.addPath(squircle)
        ctx.fillPath()
        ctx.restoreGState()

        ctx.saveGState()
        ctx.addPath(squircle)
        ctx.clip()
        if let gradient = CGGradient(colorsSpace: colorSpace,
                                     colors: [cg(color.rgb.bright), cg(color.rgb.deep)] as CFArray,
                                     locations: [0, 1]) {
            ctx.drawLinearGradient(gradient, start: CGPoint(x: iconRect.midX, y: iconRect.maxY),
                                   end: CGPoint(x: iconRect.midX, y: iconRect.minY), options: [])
        }
        ctx.restoreGState()

        // CJK characters fill their em square; Latin letters and digits sit smaller in theirs.
        let wide = glyph.unicodeScalars.first.map { $0.value >= 0x2E80 } ?? false
        var font = NSFont.systemFont(ofSize: iconRect.height * (wide ? 0.50 : 0.58), weight: .semibold)
        if let rounded = font.fontDescriptor.withDesign(.rounded),
           let roundedFont = NSFont(descriptor: rounded, size: font.pointSize) {
            font = roundedFont
        }
        let text = NSAttributedString(string: glyph, attributes: [
            .font: font, .foregroundColor: NSColor.white,
        ])
        let line = CTLineCreateWithAttributedString(text)
        let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -size * 0.006), blur: size * 0.018,
                      color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.22))
        ctx.textMatrix = .identity
        ctx.textPosition = CGPoint(x: iconRect.midX - bounds.midX, y: iconRect.midY - bounds.midY)
        CTLineDraw(line, ctx)
        ctx.restoreGState()

        ctx.saveGState()
        ctx.addPath(squircle)
        ctx.setLineWidth(max(1.5, size * 0.008))
        ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.24))
        ctx.strokePath()
        ctx.restoreGState()

        guard let image = ctx.makeImage() else { return nil }
        return NSImage(cgImage: image, size: NSSize(width: size, height: size))
    }

    @MainActor
    static func defaultSessionImage() -> NSImage {
        NSImage(named: NSImage.Name("AppIcon")) ?? NSApp.applicationIconImage
    }

    /// Normalizes a user-uploaded image into a macOS Big Sur/Sequoia continuous-corner squircle
    /// canvas (default 512x512 px) with aspect-fill center cropping and a subtle inner bevel rim,
    /// matching the visual weight of built-in Dock icons and ready to encode into `.icns` or PNG.
    static func squircleMaskedImage(from source: NSImage, pixelSize: Int = 512) -> NSImage? {
        guard pixelSize > 0,
              let cgSource = source.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            return nil
        }

        let size = CGFloat(pixelSize)
        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: pixelSize,
                  height: pixelSize,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: colorSpace,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              ) else {
            return nil
        }

        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.interpolationQuality = .high

        // macOS HIG icon grid padding (~8.4% inset) + continuous superellipse corner (~22.5%).
        let inset = size * 0.084
        let iconRect = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
        let cornerRadius = iconRect.width * 0.225
        let squircle = continuousSquirclePath(in: iconRect, radius: cornerRadius)

        // Soft drop shadow matching macOS Dock icon elevation.
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0, height: -size * 0.022),
            blur: size * 0.042,
            color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.34)
        )
        ctx.setFillColor(CGColor(srgbRed: 0.12, green: 0.12, blue: 0.14, alpha: 1))
        ctx.addPath(squircle)
        ctx.fillPath()
        ctx.restoreGState()

        // Aspect-fill crop inside the squircle mask.
        ctx.saveGState()
        ctx.addPath(squircle)
        ctx.clip()

        let srcW = CGFloat(cgSource.width)
        let srcH = CGFloat(cgSource.height)
        let scale = max(iconRect.width / max(srcW, 1), iconRect.height / max(srcH, 1))
        let drawW = srcW * scale
        let drawH = srcH * scale
        let drawRect = CGRect(
            x: iconRect.midX - drawW * 0.5,
            y: iconRect.midY - drawH * 0.5,
            width: drawW,
            height: drawH
        )
        ctx.draw(cgSource, in: drawRect)
        ctx.restoreGState()

        // Subtle glass rim so dark or light uploaded artwork remains crisp on any Dock wallpaper.
        ctx.saveGState()
        ctx.addPath(squircle)
        ctx.setLineWidth(max(1.5, size * 0.008))
        ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.24))
        ctx.strokePath()
        ctx.restoreGState()

        guard let outputCG = ctx.makeImage() else { return nil }
        return NSImage(cgImage: outputCG, size: NSSize(width: size, height: size))
    }

    private static func continuousSquirclePath(in rect: CGRect, radius: CGFloat) -> CGPath {
        let path = CGMutablePath()
        let r = min(radius, min(rect.width, rect.height) * 0.5)
        let k: CGFloat = 0.55228475 * 1.16
        let c = r * k
        let minX = rect.minX, maxX = rect.maxX
        let minY = rect.minY, maxY = rect.maxY

        path.move(to: CGPoint(x: minX + r, y: maxY))
        path.addLine(to: CGPoint(x: maxX - r, y: maxY))
        path.addCurve(
            to: CGPoint(x: maxX, y: maxY - r),
            control1: CGPoint(x: maxX - r + c, y: maxY),
            control2: CGPoint(x: maxX, y: maxY - r + c)
        )
        path.addLine(to: CGPoint(x: maxX, y: minY + r))
        path.addCurve(
            to: CGPoint(x: maxX - r, y: minY),
            control1: CGPoint(x: maxX, y: minY + r - c),
            control2: CGPoint(x: maxX - r + c, y: minY)
        )
        path.addLine(to: CGPoint(x: minX + r, y: minY))
        path.addCurve(
            to: CGPoint(x: minX, y: minY + r),
            control1: CGPoint(x: minX + r - c, y: minY),
            control2: CGPoint(x: minX, y: minY + r - c)
        )
        path.addLine(to: CGPoint(x: minX, y: maxY - r))
        path.addCurve(
            to: CGPoint(x: minX + r, y: maxY),
            control1: CGPoint(x: minX, y: maxY - r + c),
            control2: CGPoint(x: minX + r - c, y: maxY)
        )
        path.closeSubpath()
        return path
    }
}
