import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";

const pexec = promisify(execFile);

export interface OcrLine {
  text: string;
  /** 归一化坐标 [x, y, w, h]，原点左下角 */
  bbox: [number, number, number, number];
  /** Vision topCandidate 置信度 0..1，写作端可据此对低质量文本降权 */
  confidence: number;
}

// 分层 OCR 接口：vision(mac Apple Vision) / paddle(Win/Linux 本地兜底) / cloud(多模态云)。
export interface OcrBackend {
  readonly name: string;
  available(): Promise<boolean>;
  recognize(imagePath: string): Promise<OcrLine[]>;
  // 常驻进程后端（paddle）用于优雅退出、回收子进程；无状态后端（vision/cloud）不实现。
  close?(): Promise<void>;
}

// mac Apple Vision 后端：子进程调 bin-native/ocr_json，解析其 JSONL 输出。
export function createVisionBackend({ binPath }: { binPath: string }): OcrBackend {
  return {
    name: "vision",
    async available() {
      return existsSync(binPath);
    },
    async recognize(imagePath: string) {
      const { stdout } = await pexec(binPath, [imagePath], { maxBuffer: 64 * 1024 * 1024 });
      const firstLine = stdout.trim().split("\n")[0];
      if (!firstLine) return [];
      const parsed = JSON.parse(firstLine) as { lines?: OcrLine[] };
      return parsed.lines ?? [];
    },
  };
}
