import Foundation
import AVFoundation
import AppKit

// mac Tier1 抽帧后端。复用自 bilibili-series-notes 的 extract_video_frame.swift（接口保持一致）。
// 用法: extract_frame <input-video> <output-image> <seconds>

struct Args {
    let input: String
    let output: String
    let time: Double
}

func parseArgs() -> Args? {
    let args = CommandLine.arguments
    guard args.count == 4 else {
        fputs("Usage: extract_frame <input-video> <output-image> <seconds>\n", stderr)
        return nil
    }
    guard let time = Double(args[3]) else {
        fputs("Invalid seconds value: \(args[3])\n", stderr)
        return nil
    }
    return Args(input: args[1], output: args[2], time: time)
}

func writeJPEG(_ image: CGImage, to path: String) throws {
    let bitmap = NSBitmapImageRep(cgImage: image)
    guard let data = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.92]) else {
        throw NSError(domain: "extract_frame", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode JPEG"])
    }
    try data.write(to: URL(fileURLWithPath: path))
}

guard let args = parseArgs() else {
    exit(1)
}

let asset = AVURLAsset(url: URL(fileURLWithPath: args.input))
let generator = AVAssetImageGenerator(asset: asset)
generator.appliesPreferredTrackTransform = true
generator.requestedTimeToleranceAfter = .zero
generator.requestedTimeToleranceBefore = .zero

let cmTime = CMTime(seconds: args.time, preferredTimescale: 600)

do {
    let image = try generator.copyCGImage(at: cmTime, actualTime: nil)
    try writeJPEG(image, to: args.output)
    print(args.output)
} catch {
    fputs("Frame extraction failed: \(error)\n", stderr)
    exit(2)
}
