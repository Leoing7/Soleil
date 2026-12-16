// Run from the repository root with swift ios/Tools/app-icon.swift.
// Drop the macOS icon's transparent padding. iOS applies its own corner mask.
import CoreGraphics
import Foundation
import ImageIO

let source = URL(fileURLWithPath: "build/icon.png")
let destination = URL(fileURLWithPath: "ios/SSHDeckApp/Assets.xcassets/AppIcon.appiconset/Soleil.png")
guard let input = CGImageSourceCreateWithURL(source as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(input, 0, nil), image.width == 1024, image.height == 1024,
      let mark = image.cropping(to: CGRect(x: 122, y: 122, width: 780, height: 780)),
      let context = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
      let output = CGImageDestinationCreateWithURL(destination as CFURL, "public.png" as CFString, 1, nil)
else { fatalError("Cannot load the 1024px Soleil mark") }
let bounds = CGRect(x: 0, y: 0, width: 1024, height: 1024)
context.interpolationQuality = .high
context.setFillColor(red: 0.19, green: 0.72, blue: 0.80, alpha: 1)
context.fill(bounds)
context.draw(mark, in: bounds)
guard let packed = context.makeImage() else { fatalError("Cannot pack AppIcon") }
CGImageDestinationAddImage(output, packed, nil)
precondition(CGImageDestinationFinalize(output))
