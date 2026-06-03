import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";

const pexec = promisify(execFile);

// 抽帧后端抽象（对称于 src/ocr 的 OcrBackend）：mac 用 swift extract_frame，跨平台用 ffmpeg。
// 上层通过 selectFrameExtractor（src/backends.ts）按平台/可用性拿到具体实现。
export interface FrameExtractor {
  readonly name: string;
  available(): Promise<boolean>;
  /** 抽取 videoPath 在 seconds 处的一帧到 outPath（JPEG）。失败抛错，由调用方决定跳过或降级。 */
  extractFrame(args: { videoPath: string; outPath: string; seconds: number }): Promise<void>;
}

// mac swift sidecar，命令契约：<bin> <input-video> <output-image> <seconds>
export function createSwiftExtractor({ binPath }: { binPath: string }): FrameExtractor {
  return {
    name: "swift",
    async available() {
      return existsSync(binPath);
    },
    async extractFrame({ videoPath, outPath, seconds }) {
      await pexec(binPath, [videoPath, outPath, String(seconds)]);
    },
  };
}

// 跨平台 ffmpeg 后端。
// -ss 置于 -i 前做快速 seek（基于关键帧定位，对截图取证足够快）；若后续发现定帧偏差不可接受，
// 可改为 -i 在前的精确 seek，或 `-ss {sec-2} -i {in} -ss 2` 的组合 seek。
export function createFfmpegExtractor({ ffmpegPath }: { ffmpegPath: string }): FrameExtractor {
  return {
    name: "ffmpeg",
    async available() {
      return existsSync(ffmpegPath);
    },
    async extractFrame({ videoPath, outPath, seconds }) {
      await pexec(ffmpegPath, [
        "-ss",
        String(seconds),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-q:v",
        "2",
        "-y",
        outPath,
      ]);
    },
  };
}
