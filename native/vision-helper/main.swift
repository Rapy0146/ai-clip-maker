// vision-helper — small native helper for AI Clip Maker.
//
// Subcommands (stable CLI contract, consumed by the Rust backend):
//   vision-helper analyze --input <video> --start <sec> --end <sec> --fps <n> [--max-side 640]
//       JSON Lines on stdout, one object per sampled frame:
//       {"t":12.4,"w":1920,"h":1080,"faces":[{"x","y","w","h","conf","mouth"}],
//        "people":[{"x","y","w","h","conf"}],"saliency":{"x","y","w","h"}|null}
//       Boxes are normalized 0..1, origin TOP-LEFT, in the displayed (rotated) frame.
//       stderr: "progress <0..1>" lines; errors as "error: ..." with non-zero exit.
//   vision-helper rasterize --input <svg|png|jpg|webp|heic|...> --output <out.png> [--width N]
//       Renders to an RGBA PNG (alpha preserved). Prints {"w":..,"h":..}.
//   vision-helper version
//
// Build: scripts/build-vision-helper.sh

import AVFoundation
import AppKit
import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

let VERSION = "vision-helper 1.0.0"

// MARK: - Output helpers

struct CLIError: Error {
    let message: String
    let code: Int32
    init(_ message: String, code: Int32 = 1) {
        self.message = message
        self.code = code
    }
}

@inline(__always) func writeStdout(_ s: String) {
    fputs(s, stdout)
    fputs("\n", stdout)
    fflush(stdout)
}

/// Our own stderr channel. System frameworks (Vision, VideoToolbox) sometimes NSLog
/// diagnostic noise to fd 2; unless VISION_HELPER_DEBUG=1 we point fd 2 at /dev/null
/// and write progress/errors to a private duplicate of the original stderr, so the
/// caller only ever sees "progress <x>" and "error: ..." lines.
let DEBUG = ProcessInfo.processInfo.environment["VISION_HELPER_DEBUG"] == "1"
let ourStderr: UnsafeMutablePointer<FILE> = {
    let fd = dup(2)
    guard fd >= 0, let f = fdopen(fd, "w") else { return stderr }
    if !DEBUG {
        let devnull = open("/dev/null", O_WRONLY)
        if devnull >= 0 { dup2(devnull, 2); close(devnull) }
    }
    return f
}()

@inline(__always) func writeStderr(_ s: String) {
    fputs(s, ourStderr)
    fputs("\n", ourStderr)
    fflush(ourStderr)
}

/// Compact, locale-independent number formatting for JSON.
func num(_ v: Double, _ digits: Int = 4) -> String {
    if !v.isFinite { return "0" }
    var s = String(format: "%.\(digits)f", v)
    if s.contains(".") {
        while s.hasSuffix("0") { s.removeLast() }
        if s.hasSuffix(".") { s.removeLast() }
    }
    if s == "-0" { s = "0" }
    return s
}

func clamp01(_ v: Double) -> Double { min(1, max(0, v)) }

// MARK: - Argument parsing

func parseOptions(_ args: ArraySlice<String>) throws -> [String: String] {
    var out: [String: String] = [:]
    var i = args.startIndex
    while i < args.endIndex {
        let a = args[i]
        guard a.hasPrefix("--") else { throw CLIError("unexpected argument: \(a)", code: 2) }
        let key = String(a.dropFirst(2))
        if let eq = key.firstIndex(of: "=") {
            out[String(key[..<eq])] = String(key[key.index(after: eq)...])
            i += 1
            continue
        }
        guard i + 1 < args.endIndex else { throw CLIError("missing value for \(a)", code: 2) }
        out[key] = args[i + 1]
        i += 2
    }
    return out
}

func requireString(_ o: [String: String], _ k: String) throws -> String {
    guard let v = o[k], !v.isEmpty else { throw CLIError("missing required option --\(k)", code: 2) }
    return v
}

func requireDouble(_ o: [String: String], _ k: String) throws -> Double {
    let s = try requireString(o, k)
    guard let v = Double(s), v.isFinite else { throw CLIError("--\(k) must be a number, got '\(s)'", code: 2) }
    return v
}

let USAGE = """
usage:
  vision-helper analyze --input <video> --start <sec> --end <sec> --fps <n> [--max-side 640]
  vision-helper rasterize --input <image|svg> --output <out.png> [--width N]
  vision-helper version
"""

// MARK: - Orientation

/// Maps a track's preferredTransform to the EXIF-style orientation Vision needs
/// so that results are expressed in the displayed (rotated) frame.
func orientation(for t: CGAffineTransform) -> CGImagePropertyOrientation {
    let a = Int(t.a.rounded()), b = Int(t.b.rounded()), c = Int(t.c.rounded()), d = Int(t.d.rounded())
    switch (a, b, c, d) {
    case (1, 0, 0, 1): return .up
    case (0, 1, -1, 0): return .right      // 90° CW (typical iPhone portrait)
    case (0, -1, 1, 0): return .left       // 90° CCW
    case (-1, 0, 0, -1): return .down      // 180°
    case (-1, 0, 0, 1): return .upMirrored
    case (1, 0, 0, -1): return .downMirrored
    case (0, 1, 1, 0): return .leftMirrored
    case (0, -1, -1, 0): return .rightMirrored
    default: return .up
    }
}

// MARK: - Vision result conversion

/// Vision normalized rect (origin bottom-left) -> top-left-origin normalized rect, clamped.
func flipRect(_ r: CGRect) -> (x: Double, y: Double, w: Double, h: Double) {
    let x0 = clamp01(Double(r.minX)), x1 = clamp01(Double(r.maxX))
    let yTop = clamp01(1 - Double(r.maxY)), yBot = clamp01(1 - Double(r.minY))
    return (x0, yTop, max(0, x1 - x0), max(0, yBot - yTop))
}

func boxJSON(_ r: CGRect) -> String {
    let b = flipRect(r)
    return "\"x\":\(num(b.x)),\"y\":\(num(b.y)),\"w\":\(num(b.w)),\"h\":\(num(b.h))"
}

/// Mouth openness = vertical lip gap / face box height.
/// Landmark points are normalized to the face bounding box, so a y-difference of the
/// points is already a fraction of the face height. Points are de-rotated by the face
/// roll (when known) so head tilt does not inflate the measure.
/// Uses the innerLips contour (lip gap; ~0.01 closed, ~0.05-0.15 open). If innerLips is
/// missing it falls back to the outerLips contour height (larger baseline, ~0.08+).
func mouthOpenness(_ face: VNFaceObservation) -> Double? {
    guard let lm = face.landmarks else { return nil }
    let region = lm.innerLips ?? lm.outerLips
    guard let reg = region, reg.pointCount >= 3 else { return nil }
    let pts = reg.normalizedPoints
    let bw = Double(face.boundingBox.width), bh = Double(face.boundingBox.height)
    guard bw > 0, bh > 0 else { return nil }
    // work in a square-ish space (face box aspect) to de-rotate correctly
    let aspect = bw / bh
    var cx = 0.0, cy = 0.0
    for p in pts { cx += Double(p.x) * aspect; cy += Double(p.y) }
    cx /= Double(pts.count); cy /= Double(pts.count)
    let roll = face.roll?.doubleValue ?? 0
    let cr = cos(-roll), sr = sin(-roll)
    var minY = Double.greatestFiniteMagnitude, maxY = -Double.greatestFiniteMagnitude
    for p in pts {
        let dx = Double(p.x) * aspect - cx, dy = Double(p.y) - cy
        let ry = dx * sr + dy * cr
        minY = min(minY, ry); maxY = max(maxY, ry)
    }
    let v = maxY - minY
    return v.isFinite ? max(0, v) : nil
}

/// Saliency: highest-confidence salient object; fallback to bbox of heat-map cells >= 50% of max.
func saliencyRect(_ obs: VNSaliencyImageObservation) -> CGRect? {
    if let objs = obs.salientObjects, !objs.isEmpty {
        let best = objs.max { a, b in
            if a.confidence != b.confidence { return a.confidence < b.confidence }
            return a.boundingBox.width * a.boundingBox.height < b.boundingBox.width * b.boundingBox.height
        }!
        return best.boundingBox
    }
    let pb = obs.pixelBuffer
    guard CVPixelBufferGetPixelFormatType(pb) == kCVPixelFormatType_OneComponent32Float else { return nil }
    CVPixelBufferLockBaseAddress(pb, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
    let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
    let rowBytes = CVPixelBufferGetBytesPerRow(pb)
    guard let base = CVPixelBufferGetBaseAddress(pb), w > 0, h > 0 else { return nil }
    var maxV: Float = 0
    for y in 0..<h {
        let row = base.advanced(by: y * rowBytes).assumingMemoryBound(to: Float.self)
        for x in 0..<w { maxV = max(maxV, row[x]) }
    }
    guard maxV > 0 else { return nil }
    let thr = maxV * 0.5
    var x0 = w, x1 = -1, y0 = h, y1 = -1
    for y in 0..<h {
        let row = base.advanced(by: y * rowBytes).assumingMemoryBound(to: Float.self)
        for x in 0..<w where row[x] >= thr {
            x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y)
        }
    }
    guard x1 >= x0, y1 >= y0 else { return nil }
    // heat map rows are top-down; return in Vision (bottom-left) convention for flipRect
    let nx = Double(x0) / Double(w), nw = Double(x1 - x0 + 1) / Double(w)
    let nyTop = Double(y0) / Double(h), nh = Double(y1 - y0 + 1) / Double(h)
    return CGRect(x: nx, y: 1 - nyTop - nh, width: nw, height: nh)
}

// MARK: - analyze

func runAnalyze(_ o: [String: String]) throws {
    let input = try requireString(o, "input")
    let start = try requireDouble(o, "start")
    let end = try requireDouble(o, "end")
    let fps = try requireDouble(o, "fps")
    let maxSide = o["max-side"].map { Int($0) ?? -1 } ?? 640
    guard fps > 0 else { throw CLIError("--fps must be > 0", code: 2) }
    guard start >= 0, end > start else { throw CLIError("--end must be greater than --start (and start >= 0)", code: 2) }
    guard maxSide >= 0 else { throw CLIError("--max-side must be a non-negative integer (0 = no downscale)", code: 2) }
    guard FileManager.default.isReadableFile(atPath: input) else { throw CLIError("input not found or not readable: \(input)") }

    let asset = AVURLAsset(url: URL(fileURLWithPath: input), options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    guard let track = asset.tracks(withMediaType: .video).first else {
        throw CLIError("no video track in \(input)")
    }
    let natural = track.naturalSize
    let xf = track.preferredTransform
    let orient = orientation(for: xf)
    let disp = natural.applying(xf)
    let dispW = Int(abs(disp.width).rounded()), dispH = Int(abs(disp.height).rounded())
    guard natural.width > 0, natural.height > 0 else { throw CLIError("video track has zero size") }

    let duration = CMTimeGetSeconds(asset.duration)
    let endClamped = duration.isFinite && duration > 0 ? min(end, duration) : end
    guard endClamped > start else { throw CLIError("--start \(start) is beyond the video duration \(num(duration, 3))") }

    // Decoder-side downscale (in the unrotated buffer orientation).
    var settings: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ]
    let longSide = max(natural.width, natural.height)
    if maxSide > 0 && longSide > CGFloat(maxSide) {
        let s = CGFloat(maxSide) / longSide
        let w = max(16, Int((natural.width * s / 2).rounded()) * 2)
        let h = max(16, Int((natural.height * s / 2).rounded()) * 2)
        settings[kCVPixelBufferWidthKey as String] = w
        settings[kCVPixelBufferHeightKey as String] = h
    }

    let reader: AVAssetReader
    do { reader = try AVAssetReader(asset: asset) } catch {
        throw CLIError("cannot open video: \(error.localizedDescription)")
    }
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { throw CLIError("cannot decode this video track") }
    reader.add(output)
    // Start a bit early so the frame at/just before `start` is delivered.
    let ts = CMTime(seconds: max(0, start - 0.05), preferredTimescale: 600)
    let te = CMTime(seconds: endClamped + 0.05, preferredTimescale: 600)
    reader.timeRange = CMTimeRange(start: ts, end: te)
    guard reader.startReading() else {
        throw CLIError("cannot start decoding: \(reader.error?.localizedDescription ?? "unknown error")")
    }

    let nominal = Double(track.nominalFrameRate)
    let halfFrame = nominal > 0 ? 0.5 / nominal : 0.02
    let step = 1.0 / fps
    var target = start
    let totalSamples = max(1, Int(((endClamped - start) / step).rounded(.up)))
    var emitted = 0
    var lastProgress = -1.0

    // Reused requests (configuration only; results are per-perform).
    let faceReq = VNDetectFaceLandmarksRequest()
    let humanReq = VNDetectHumanRectanglesRequest()
    humanReq.upperBodyOnly = true
    let salReq = VNGenerateAttentionBasedSaliencyImageRequest()

    writeStderr("progress 0")
    var done = false
    while !done {
        try autoreleasepool {
            guard let sb = output.copyNextSampleBuffer() else { done = true; return }
            let pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb))
            guard pts.isFinite else { return }
            if pts >= endClamped { done = true; return }
            if pts + halfFrame < target { return } // not a sample frame
            guard let pb = CMSampleBufferGetImageBuffer(sb) else { return }

            if DEBUG && emitted == 0 {
                writeStderr("debug: buffer \(CVPixelBufferGetWidth(pb))x\(CVPixelBufferGetHeight(pb)) natural \(Int(natural.width))x\(Int(natural.height)) orientation \(orient.rawValue) display \(dispW)x\(dispH)")
            }
            let handler = VNImageRequestHandler(cvPixelBuffer: pb, orientation: orient, options: [:])
            do {
                try handler.perform([faceReq, humanReq, salReq])
            } catch {
                throw CLIError("vision analysis failed at t=\(num(pts, 3)): \(error.localizedDescription)")
            }

            var faces: [String] = []
            for f in faceReq.results ?? [] {
                let m = mouthOpenness(f).map { num($0) } ?? "null"
                faces.append("{\(boxJSON(f.boundingBox)),\"conf\":\(num(Double(f.confidence), 3)),\"mouth\":\(m)}")
            }
            var people: [String] = []
            for p in humanReq.results ?? [] {
                people.append("{\(boxJSON(p.boundingBox)),\"conf\":\(num(Double(p.confidence), 3))}")
            }
            var sal = "null"
            if let so = salReq.results?.first, let r = saliencyRect(so) {
                sal = "{\(boxJSON(r))}"
            }
            let reportT = max(pts, 0)
            writeStdout("{\"t\":\(num(reportT, 3)),\"w\":\(dispW),\"h\":\(dispH),\"faces\":[\(faces.joined(separator: ","))],\"people\":[\(people.joined(separator: ","))],\"saliency\":\(sal)}")
            emitted += 1

            // advance to the next sample time strictly after this frame
            while target <= pts + halfFrame { target += step }
            if target >= endClamped { done = true }

            let p = min(1, Double(emitted) / Double(totalSamples))
            if p - lastProgress >= 0.01 {
                writeStderr("progress \(num(p, 3))")
                lastProgress = p
            }
        }
    }
    if reader.status == .reading { reader.cancelReading() }
    if reader.status == .failed {
        throw CLIError("video decoding failed: \(reader.error?.localizedDescription ?? "unknown error")")
    }
    if lastProgress < 1 { writeStderr("progress 1") }
    if emitted == 0 {
        throw CLIError("no frames decoded in range [\(num(start, 3)), \(num(endClamped, 3))]")
    }
}

// MARK: - rasterize

func runRasterize(_ o: [String: String]) throws {
    let input = try requireString(o, "input")
    let outPath = try requireString(o, "output")
    var reqWidth: Int? = nil
    if let ws = o["width"] {
        guard let w = Int(ws), w > 0, w <= 16384 else { throw CLIError("--width must be an integer 1..16384", code: 2) }
        reqWidth = w
    }
    guard FileManager.default.isReadableFile(atPath: input) else { throw CLIError("input not found or not readable: \(input)") }
    let url = URL(fileURLWithPath: input)
    let isSVG = url.pathExtension.lowercased() == "svg" || url.pathExtension.lowercased() == "svgz"

    var srcCG: CGImage? = nil
    var nsImage: NSImage? = nil
    var srcW = 0.0, srcH = 0.0

    if !isSVG, let src = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(src) > 0,
       let img = CGImageSourceCreateImageAtIndex(src, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) {
        // Apply EXIF orientation for photos.
        var oriented = img
        if let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
           let ov = props[kCGImagePropertyOrientation] as? UInt32, ov != 1,
           let o = CGImagePropertyOrientation(rawValue: ov) {
            let ci = CIImage(cgImage: img).oriented(o)
            let ctx = CIContext(options: [.useSoftwareRenderer: false])
            if let r = ctx.createCGImage(ci, from: ci.extent, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)) {
                oriented = r
            }
        }
        srcCG = oriented
        srcW = Double(oriented.width); srcH = Double(oriented.height)
    } else {
        // SVG (and anything ImageIO can't read): NSImage handles SVG on macOS 14+.
        guard let img = NSImage(contentsOf: url), img.isValid else {
            throw CLIError(isSVG ? "cannot render SVG (needs macOS 14 or later, or the file is invalid): \(input)" : "unsupported or invalid image: \(input)")
        }
        nsImage = img
        srcW = Double(img.size.width); srcH = Double(img.size.height)
        if srcW <= 0 || srcH <= 0, let rep = img.representations.first {
            srcW = Double(rep.pixelsWide); srcH = Double(rep.pixelsHigh)
        }
    }
    guard srcW > 0, srcH > 0 else { throw CLIError("image has zero size: \(input)") }

    let outW: Int, outH: Int
    if let w = reqWidth {
        outW = w
        outH = max(1, Int((Double(w) * srcH / srcW).rounded()))
    } else {
        outW = max(1, Int(srcW.rounded())); outH = max(1, Int(srcH.rounded()))
    }
    guard outW * outH <= 16384 * 16384 else { throw CLIError("output too large") }

    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(data: nil, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw CLIError("cannot allocate \(outW)x\(outH) bitmap")
    }
    ctx.clear(CGRect(x: 0, y: 0, width: outW, height: outH))
    ctx.interpolationQuality = .high
    let dst = CGRect(x: 0, y: 0, width: outW, height: outH)
    if let cg = srcCG {
        ctx.draw(cg, in: dst)
    } else if let img = nsImage {
        let g = NSGraphicsContext(cgContext: ctx, flipped: false)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = g
        img.draw(in: dst, from: .zero, operation: .copy, fraction: 1.0)
        NSGraphicsContext.restoreGraphicsState()
    }
    guard let outImg = ctx.makeImage() else { throw CLIError("rendering failed") }

    let outURL = URL(fileURLWithPath: outPath)
    let dir = outURL.deletingLastPathComponent()
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    guard let dest = CGImageDestinationCreateWithURL(outURL as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw CLIError("cannot create output file: \(outPath)")
    }
    CGImageDestinationAddImage(dest, outImg, nil)
    guard CGImageDestinationFinalize(dest) else { throw CLIError("cannot write PNG: \(outPath)") }
    writeStdout("{\"w\":\(outW),\"h\":\(outH)}")
}

// MARK: - main

func main() -> Int32 {
    _ = ourStderr // set up the stderr channel before any framework is touched
    let args = CommandLine.arguments
    guard args.count >= 2 else {
        writeStderr(USAGE)
        return 2
    }
    do {
        switch args[1] {
        case "version", "--version", "-v":
            writeStdout(VERSION)
        case "analyze":
            try runAnalyze(try parseOptions(args[2...]))
        case "rasterize":
            try runRasterize(try parseOptions(args[2...]))
        case "help", "--help", "-h":
            writeStdout(USAGE)
        default:
            writeStderr("error: unknown command '\(args[1])'\n" + USAGE)
            return 2
        }
    } catch let e as CLIError {
        writeStderr("error: \(e.message)")
        return e.code
    } catch {
        writeStderr("error: \(error.localizedDescription)")
        return 1
    }
    return 0
}

exit(main())
