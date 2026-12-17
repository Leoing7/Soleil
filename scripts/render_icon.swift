// Draws the Soleil icon (A2 master): a sky-blue macOS squircle with a near-white
// macwindow frame, solid titlebar, and a warm amber sun disc rising above the horizon.
//
// Writes every size macOS uses:
//   App/Resources/Assets.xcassets/AppIcon.appiconset/*.png   (App icon)
//   Helper/Session.icns                                       (Session helper icon, sun fully risen)
//
// Run from the repository root on a Mac with Xcode:  swift scripts/render_icon.swift
// Everything is vector drawing scaled per size, so small sizes stay sharp.

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// MARK: Palette

enum Palette {
    static let skyTop: UInt32 = 0x2D72DE
    static let skyMid: UInt32 = 0x1449A8
    static let skyBottom: UInt32 = 0x123A8A

    static let belowHorizonTop: UInt32 = 0x0F2C5C
    static let belowHorizonBottom: UInt32 = 0x0B224A

    static let sunTop: UInt32 = 0xFFC857
    static let sunBottom: UInt32 = 0xFF9F1C

    static let frameWhite: UInt32 = 0xF4F7FB
    static let dotBlue: UInt32 = 0x1C54B5
    static let shadowNavy: UInt32 = 0x050D1A
}

// MARK: Helpers

let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(
        srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
        green: CGFloat((hex >> 8) & 0xFF) / 255,
        blue: CGFloat(hex & 0xFF) / 255,
        alpha: alpha
    )
}

func gradient(_ stops: [(CGFloat, CGColor)]) -> CGGradient {
    CGGradient(colorsSpace: sRGB, colors: stops.map(\.1) as CFArray, locations: stops.map(\.0))!
}

/// Rounded rect with continuous corners (Apple macOS app icon squircle).
func continuousRect(_ rect: CGRect, radius: CGFloat) -> CGPath {
    let r = min(radius, min(rect.width, rect.height) / 2 / 1.52866483)
    let (minX, minY, maxX, maxY) = (rect.minX, rect.minY, rect.maxX, rect.maxY)
    func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }
    let a = 1.52866483 * r, b = 1.08849323 * r, c = 0.86840689 * r
    let d = 0.66993427 * r, e = 0.06549600 * r, f = 0.37282392 * r, g = 0.15524930 * r
    let p = CGMutablePath()
    p.move(to: pt(minX + a, minY))
    p.addLine(to: pt(maxX - a, minY))
    p.addCurve(to: pt(maxX - d, minY + e), control1: pt(maxX - b, minY), control2: pt(maxX - c, minY))
    p.addCurve(to: pt(maxX - e, minY + d), control1: pt(maxX - f, minY + g), control2: pt(maxX - g, minY + f))
    p.addCurve(to: pt(maxX, minY + a), control1: pt(maxX, minY + c), control2: pt(maxX, minY + b))
    p.addLine(to: pt(maxX, maxY - a))
    p.addCurve(to: pt(maxX - e, maxY - d), control1: pt(maxX, maxY - b), control2: pt(maxX, maxY - c))
    p.addCurve(to: pt(maxX - d, maxY - e), control1: pt(maxX - g, maxY - f), control2: pt(maxX - f, maxY - g))
    p.addCurve(to: pt(maxX - a, maxY), control1: pt(maxX - c, maxY), control2: pt(maxX - b, maxY))
    p.addLine(to: pt(minX + a, maxY))
    p.addCurve(to: pt(minX + d, maxY - e), control1: pt(minX + b, maxY), control2: pt(minX + c, maxY))
    p.addCurve(to: pt(minX + e, maxY - d), control1: pt(minX + f, maxY - g), control2: pt(minX + g, maxY - f))
    p.addCurve(to: pt(minX, maxY - a), control1: pt(minX, maxY - c), control2: pt(minX, maxY - b))
    p.addLine(to: pt(minX, minY + a))
    p.addCurve(to: pt(minX + e, minY + d), control1: pt(minX, minY + b), control2: pt(minX, minY + c))
    p.addCurve(to: pt(minX + d, minY + e), control1: pt(minX + g, minY + f), control2: pt(minX + f, minY + g))
    p.addCurve(to: pt(minX + a, minY), control1: pt(minX + c, minY), control2: pt(minX + b, minY))
    p.closeSubpath()
    return p
}

extension CGContext {
    func fill(_ path: CGPath, linear stops: [(CGFloat, CGColor)], from start: CGPoint, to end: CGPoint) {
        saveGState()
        addPath(path)
        clip()
        drawLinearGradient(gradient(stops), start: start, end: end, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        restoreGState()
    }
}

// MARK: Drawing

func drawIcon(in ctx: CGContext, pixels: Int, sessionVariant: Bool) {
    let scale = CGFloat(pixels) / 1024.0
    let isSmall = pixels <= 32

    ctx.saveGState()
    // Flip into 1024x1024 top-down SVG coordinate space.
    ctx.translateBy(x: 0, y: CGFloat(pixels))
    ctx.scaleBy(x: scale, y: -scale)

    let bodyRect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let squircle = continuousRect(bodyRect, radius: 185)

    // 1. Base squircle with subtle macOS shadow (omitted at <=32px for crisp edges)
    if !isSmall {
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -14 * scale), blur: 18 * scale, color: color(Palette.shadowNavy, 0.30))
        ctx.addPath(squircle)
        ctx.setFillColor(color(Palette.skyMid))
        ctx.fillPath()
        ctx.restoreGState()
    }

    ctx.fill(squircle, linear: [
        (0.0, color(Palette.skyTop)),
        (0.55, color(Palette.skyMid)),
        (1.0, color(Palette.skyBottom))
    ], from: CGPoint(x: 223.6, y: 100), to: CGPoint(x: 800.4, y: 924))

    // 2. Window geometry (simplified bold version at <=32px)
    let winRect = isSmall
        ? CGRect(x: 234, y: 270, width: 556, height: 468)
        : CGRect(x: 224, y: 260, width: 576, height: 488)
    let winRadius: CGFloat = isSmall ? 64 : 68
    let winPath = CGPath(roundedRect: winRect, cornerWidth: winRadius, cornerHeight: winRadius, transform: nil)
    let horizonY: CGFloat = isSmall ? 622 : 620

    ctx.saveGState()
    ctx.addPath(winPath)
    ctx.clip()

    if !isSmall {
        ctx.setFillColor(color(Palette.skyTop, 0.18))
        ctx.fill(CGRect(x: winRect.minX, y: winRect.minY, width: winRect.width, height: 360))
    }

    // Sun disc: session variant rises completely above horizon; main variant rises ~2/3
    let sunCenterY: CGFloat = sessionVariant ? 486 : 574
    let sunRadius: CGFloat = sessionVariant ? 118 : (isSmall ? 158 : 154)
    let sunRect = CGRect(
        x: 512 - sunRadius,
        y: sunCenterY - sunRadius,
        width: sunRadius * 2,
        height: sunRadius * 2
    )
    let sunPath = CGPath(ellipseIn: sunRect, transform: nil)
    ctx.fill(sunPath, linear: [
        (0.0, color(Palette.sunTop)),
        (1.0, color(Palette.sunBottom))
    ], from: CGPoint(x: 512, y: sunRect.minY), to: CGPoint(x: 512, y: sunRect.maxY))

    // Below horizon
    let belowRect = CGRect(x: winRect.minX, y: horizonY, width: winRect.width, height: winRect.maxY - horizonY)
    let belowPath = CGPath(rect: belowRect, transform: nil)
    ctx.fill(belowPath, linear: [
        (0.0, color(Palette.belowHorizonTop)),
        (1.0, color(Palette.belowHorizonBottom))
    ], from: CGPoint(x: 512, y: belowRect.minY), to: CGPoint(x: 512, y: belowRect.maxY))

    if !isSmall {
        ctx.setStrokeColor(color(Palette.frameWhite, 0.32))
        ctx.setLineWidth(6)
        ctx.move(to: CGPoint(x: winRect.minX + 22, y: horizonY))
        ctx.addLine(to: CGPoint(x: winRect.maxX - 22, y: horizonY))
        ctx.strokePath()
    }
    ctx.restoreGState()

    // 3. Solid titlebar + window frame rendered in a transparency layer to avoid corner overlap seams
    let frameAlpha: CGFloat = isSmall ? 0.95 : 0.92
    ctx.saveGState()
    ctx.setAlpha(frameAlpha)
    ctx.beginTransparencyLayer(auxiliaryInfo: nil)

    ctx.saveGState()
    ctx.addPath(winPath)
    ctx.clip()

    let titlebarHeight: CGFloat = isSmall ? 106 : 92
    ctx.setFillColor(color(Palette.frameWhite, 1.0))
    ctx.fill(CGRect(x: winRect.minX, y: winRect.minY, width: winRect.width, height: titlebarHeight))

    if !isSmall {
        ctx.setFillColor(color(Palette.dotBlue, 0.82))
        for cx in [304.0, 344.0, 384.0] {
            ctx.fillEllipse(in: CGRect(x: cx - 11, y: 316 - 11, width: 22, height: 22))
        }
    }
    ctx.restoreGState()

    ctx.setStrokeColor(color(Palette.frameWhite, 1.0))
    ctx.setLineWidth(isSmall ? 64 : 44)
    ctx.addPath(winPath)
    ctx.strokePath()

    ctx.endTransparencyLayer()
    ctx.restoreGState()

    ctx.restoreGState()
}

// MARK: Output

func render(pixels: Int, sessionVariant: Bool = false) -> CGImage {
    let ctx = CGContext(
        data: nil,
        width: pixels,
        height: pixels,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: sRGB,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.interpolationQuality = .high
    drawIcon(in: ctx, pixels: pixels, sessionVariant: sessionVariant)
    return ctx.makeImage()!
}

func writePNG(_ image: CGImage, to url: URL) {
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fatalError("cannot write \(url.path)")
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { fatalError("cannot write \(url.path)") }
}

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let appIconSet = root.appendingPathComponent("App/Resources/Assets.xcassets/AppIcon.appiconset")
let helperIcon = root.appendingPathComponent("Helper/Session.icns")
guard FileManager.default.fileExists(atPath: appIconSet.path) else {
    fatalError("run from the repository root (missing \(appIconSet.path))")
}

let slots: [(Int, Int)] = [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2), (256, 1), (256, 2), (512, 1), (512, 2)]
func fileName(_ points: Int, _ scale: Int) -> String {
    "icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"
}

let iconset = FileManager.default.temporaryDirectory.appendingPathComponent("Session-\(UUID().uuidString).iconset")
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: iconset) }

var appCache: [Int: CGImage] = [:]
var sessionCache: [Int: CGImage] = [:]
var entries: [String] = []
for (points, scale) in slots {
    let pixels = points * scale
    let appImage = appCache[pixels] ?? render(pixels: pixels, sessionVariant: false)
    appCache[pixels] = appImage
    let sessionImage = sessionCache[pixels] ?? render(pixels: pixels, sessionVariant: true)
    sessionCache[pixels] = sessionImage

    let name = fileName(points, scale)
    writePNG(appImage, to: appIconSet.appendingPathComponent(name))
    writePNG(sessionImage, to: iconset.appendingPathComponent(name))
    entries.append(#"    { "filename" : "\#(name)", "idiom" : "mac", "scale" : "\#(scale)x", "size" : "\#(points)x\#(points)" }"#)
}
let contents = "{\n  \"images\" : [\n" + entries.joined(separator: ",\n") + "\n  ],\n  \"info\" : { \"author\" : \"xcode\", \"version\" : 1 }\n}\n"
try contents.write(to: appIconSet.appendingPathComponent("Contents.json"), atomically: true, encoding: .utf8)

let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = ["-c", "icns", iconset.path, "-o", helperIcon.path]
try iconutil.run()
iconutil.waitUntilExit()
guard iconutil.terminationStatus == 0 else { fatalError("iconutil failed (\(iconutil.terminationStatus))") }

print("AppIcon.appiconset: \(slots.count) images; Helper/Session.icns written (fully-risen sun variant)")
