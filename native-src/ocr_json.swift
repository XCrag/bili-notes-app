import Foundation
import ImageIO
import Vision

// mac Tier1 OCR 后端（改造自 bilibili-series-notes 的 ocr_image.swift）。
// 与原版区别：输出结构化 JSON（每张图一行 JSONL），带 confidence 与归一化 bbox，
// 供上层 OcrBackend 解析、并让写作端按置信度对低质量文本降权。
// 用法: ocr_json <image> [image...]
// 每行输出: {"frame": "<path>", "lines": [{"text": "...", "confidence": 0.9, "bbox": [x,y,w,h]}]}

func recognize(at path: String) throws -> [String: Any] {
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
        throw NSError(domain: "ocr_json", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "Unable to open image source: \(path)"])
    }
    guard let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw NSError(domain: "ocr_json", code: 2,
                      userInfo: [NSLocalizedDescriptionKey: "Unable to decode image: \(path)"])
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["zh-Hans", "en-US"]

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])

    var lines: [[String: Any]] = []
    for observation in (request.results ?? []) {
        guard let candidate = observation.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        // boundingBox 为归一化坐标(0..1)，原点在左下角
        let box = observation.boundingBox
        lines.append([
            "text": text,
            "confidence": candidate.confidence,
            "bbox": [box.origin.x, box.origin.y, box.size.width, box.size.height],
        ])
    }
    return ["frame": path, "lines": lines]
}

let paths = Array(CommandLine.arguments.dropFirst())
if paths.isEmpty {
    fputs("usage: ocr_json <image> [image...]\n", stderr)
    exit(1)
}

for path in paths {
    do {
        let result = try recognize(at: path)
        let data = try JSONSerialization.data(withJSONObject: result, options: [])
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    } catch {
        fputs("error: \(error.localizedDescription)\n", stderr)
        exit(2)
    }
}
