#!/usr/bin/env swift
import Cocoa
import CoreGraphics

guard CommandLine.arguments.count >= 3 else {
    fputs("Usage: swift make-icon.swift <source-image> <output-dir>\n", stderr)
    exit(1)
}

let sourceURL = URL(fileURLWithPath: CommandLine.arguments[1])
let outDir = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
let iconsetDir = outDir.appendingPathComponent("AppIcon.iconset", isDirectory: true)
try FileManager.default.createDirectory(at: iconsetDir, withIntermediateDirectories: true)

guard let sourceImage = NSImage(contentsOf: sourceURL) else {
    fputs("Failed to load source artwork at \(sourceURL.path)\n", stderr)
    exit(1)
}

func renderSquircleIcon(size: Int, artwork: NSImage) -> NSBitmapImageRep {
    let s = CGFloat(size)
    let targetRep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    targetRep.size = NSSize(width: s, height: s)

    NSGraphicsContext.saveGraphicsState()
    let nsCtx = NSGraphicsContext(bitmapImageRep: targetRep)!
    NSGraphicsContext.current = nsCtx
    let ctx = nsCtx.cgContext

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high
    ctx.clear(CGRect(x: 0, y: 0, width: s, height: s))

    // Standard macOS Big Sur / Sequoia icon proportions (~824/1024 inset)
    let inset = s * 0.095
    let rect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let cornerRadius = rect.width * 0.228
    let squirclePath = CGPath(roundedRect: rect, cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)

    // Soft macOS outer drop shadow
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -s * 0.016),
        blur: s * 0.034,
        color: NSColor(calibratedWhite: 0.0, alpha: 0.30).cgColor
    )
    ctx.addPath(squirclePath)
    ctx.setFillColor(NSColor(calibratedRed: 0.96, green: 0.95, blue: 0.93, alpha: 1.0).cgColor)
    ctx.fillPath()
    ctx.restoreGState()

    // Clip artwork into squircle
    ctx.saveGState()
    ctx.addPath(squirclePath)
    ctx.clip()

    artwork.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1.0)

    // Subtle ink hairline rim so white Xuan paper reads crisply on both light and dark macOS wallpapers
    let rimInset = max(0.6, s * 0.004)
    let rimRect = rect.insetBy(dx: rimInset, dy: rimInset)
    let rimPath = CGPath(roundedRect: rimRect, cornerWidth: cornerRadius - rimInset, cornerHeight: cornerRadius - rimInset, transform: nil)
    ctx.addPath(rimPath)
    ctx.setStrokeColor(NSColor(calibratedWhite: 0.08, alpha: 0.16).cgColor)
    ctx.setLineWidth(max(1.0, s * 0.008))
    ctx.strokePath()

    ctx.restoreGState()
    NSGraphicsContext.restoreGraphicsState()
    return targetRep
}

let specs: [(Int, String)] = [
    (16, "icon_16x16.png"),
    (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"),
    (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"),
    (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"),
    (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"),
    (1024, "icon_512x512@2x.png"),
]

for (px, filename) in specs {
    let rep = renderSquircleIcon(size: px, artwork: sourceImage)
    guard let png = rep.representation(using: .png, properties: [:]) else {
        fputs("Failed to encode PNG \(filename)\n", stderr)
        exit(1)
    }
    try png.write(to: iconsetDir.appendingPathComponent(filename))
}

print("Generated monochrome ink-wash iconset at \(iconsetDir.path)")
