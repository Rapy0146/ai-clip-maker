// Draws the app icon (1024×1024 PNG) with CoreGraphics. Usage: swift make-icon.swift out.png
import AppKit
let size: CGFloat = 1024
let img = NSImage(size: NSSize(width: size, height: size))
img.lockFocus()
let ctx = NSGraphicsContext.current!.cgContext
let inset: CGFloat = 100
let rect = CGRect(x: inset, y: inset, width: size - 2*inset, height: size - 2*inset)
let path = CGPath(roundedRect: rect, cornerWidth: 185, cornerHeight: 185, transform: nil)
ctx.addPath(path); ctx.clip()
let colors = [NSColor(calibratedRed: 0.13, green: 0.14, blue: 0.17, alpha: 1).cgColor,
              NSColor(calibratedRed: 0.06, green: 0.06, blue: 0.08, alpha: 1).cgColor] as CFArray
let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1])!
ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: size), end: CGPoint(x: 0, y: 0), options: [])
// vertical "phone" frame
let phone = CGRect(x: 372, y: 230, width: 280, height: 500)
let accent = [NSColor(calibratedRed: 1.0, green: 0.42, blue: 0.29, alpha: 1).cgColor,
              NSColor(calibratedRed: 0.98, green: 0.20, blue: 0.52, alpha: 1).cgColor] as CFArray
let g2 = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: accent, locations: [0, 1])!
ctx.saveGState()
ctx.addPath(CGPath(roundedRect: phone, cornerWidth: 46, cornerHeight: 46, transform: nil)); ctx.clip()
ctx.drawLinearGradient(g2, start: CGPoint(x: phone.minX, y: phone.maxY), end: CGPoint(x: phone.maxX, y: phone.minY), options: [])
ctx.restoreGState()
// play triangle
ctx.setFillColor(NSColor.white.cgColor)
ctx.move(to: CGPoint(x: 470, y: 400)); ctx.addLine(to: CGPoint(x: 470, y: 560)); ctx.addLine(to: CGPoint(x: 590, y: 480)); ctx.closePath(); ctx.fillPath()
// wide frame hint (landscape source) behind
ctx.setStrokeColor(NSColor(white: 1, alpha: 0.35).cgColor); ctx.setLineWidth(14)
ctx.addPath(CGPath(roundedRect: CGRect(x: 230, y: 330, width: 564, height: 300), cornerWidth: 34, cornerHeight: 34, transform: nil)); ctx.strokePath()
// subtitle bars
ctx.setFillColor(NSColor.white.cgColor)
ctx.addPath(CGPath(roundedRect: CGRect(x: 412, y: 300, width: 200, height: 22), cornerWidth: 11, cornerHeight: 11, transform: nil)); ctx.fillPath()
ctx.setFillColor(NSColor(calibratedRed: 1, green: 0.85, blue: 0.2, alpha: 1).cgColor)
ctx.addPath(CGPath(roundedRect: CGRect(x: 442, y: 266, width: 140, height: 22), cornerWidth: 11, cornerHeight: 11, transform: nil)); ctx.fillPath()
img.unlockFocus()
let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
