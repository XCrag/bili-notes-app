import { existsSync } from "node:fs";
import {
  createSwiftExtractor,
  createFfmpegExtractor,
  type FrameExtractor,
} from "./frame/index.ts";
import { createVisionBackend, type OcrBackend, type OcrLine } from "./ocr/index.ts";
import { createPaddleBackend } from "./ocr/paddle.ts";
import { createCloudOcrBackend } from "./ocr/cloud.ts";
import type { LLMConfig } from "./llm/provider.ts";

// 抽帧 / OCR 的后端选择与降级层。集中所有"按平台与可用性挑后端"的逻辑，
// 替代此前散落在 orchestrator/cli/job-runner 的硬编码（vision + swift）。
// 路径由上层提供：开发期相对 bin-native；分发期由 Rust 下载后经 env 注入（P3.2+）。
export interface BackendConfig {
  /** mac swift extract_frame 路径 */
  swiftBin?: string;
  /** 跨平台 ffmpeg 路径 */
  ffmpegPath?: string;
  /** mac Apple Vision ocr_json 路径 */
  visionBin?: string;
  /** 本地 PaddleOCR-json 可执行文件路径（Win/Linux 本地兜底；mac 通常无此 bin、责任链自动跳过） */
  paddleBin?: string;
  /** PaddleOCR-json 模型库目录（缺省则用可执行文件内置默认） */
  paddleModelDir?: string;
  /** 云 OCR 用的多模态 LLM 配置（独立于写作 llm，避免写作用纯文本模型时无视觉能力） */
  ocrLlm?: LLMConfig;
}

// 抽帧后端选择：mac 优先 swift（若 bin 就绪），否则 ffmpeg；mac 未配 ffmpeg 时回落 swift。
export function selectFrameExtractor(cfg: BackendConfig): FrameExtractor {
  if (process.platform === "darwin" && cfg.swiftBin && existsSync(cfg.swiftBin)) {
    return createSwiftExtractor({ binPath: cfg.swiftBin });
  }
  if (cfg.ffmpegPath) return createFfmpegExtractor({ ffmpegPath: cfg.ffmpegPath });
  if (cfg.swiftBin) return createSwiftExtractor({ binPath: cfg.swiftBin });
  throw new Error("无可用抽帧后端（缺 swift / ffmpeg 路径）");
}

// OCR 责任链：按优先级排列候选后端。本地优先（vision/paddle 免费、快、契合 local-first），
// 云 OCR 作兜底。mac 命中 vision；Win/Linux 命中 paddle（mac 无 paddle bin、existsSync 假而跳过）；
// 本地后端都不可用时云即首选。
export function buildOcrChain(cfg: BackendConfig): OcrBackend[] {
  const chain: OcrBackend[] = [];
  if (cfg.visionBin) chain.push(createVisionBackend({ binPath: cfg.visionBin }));
  if (cfg.paddleBin) {
    chain.push(createPaddleBackend({ bin: cfg.paddleBin, modelsDir: cfg.paddleModelDir }));
  }
  if (cfg.ocrLlm) chain.push(createCloudOcrBackend({ llm: cfg.ocrLlm }));
  return chain;
}

// 选定首个可用的 OCR 后端：后端可用性（bin 是否存在 / key 是否配）在整集内稳定，
// 故整集复用同一后端，避免逐图重复 available() 探测。
// 注意：paddle 的 available() 只查 bin 文件存在、不验进程能否起；若 bin 在但启动失败（缺依赖），
// 不会自动降级到云，而是由 orchestrator 的连续失败熔断暴露——契合 local-first：用户既配了本地 bin，
// 启动失败应排查环境而非静默改烧云 token。
export async function selectOcrBackend(cfg: BackendConfig): Promise<OcrBackend> {
  for (const backend of buildOcrChain(cfg)) {
    if (await backend.available()) return backend;
  }
  throw new Error("无可用 OCR 后端（缺 vision / paddle / 云配置）");
}

// 逐图责任链降级：某后端对某图识别失败时自动尝试链上下一个。
// 多后端共存时用（如云 OCR 中途限流时回退本地）；当前 orchestrator 走 selectOcrBackend 单后端模式，
// 此函数留作未来"逐帧自动降级"开关启用。
export async function recognizeWithFallback(
  image: string,
  chain: OcrBackend[],
): Promise<OcrLine[]> {
  for (const backend of chain) {
    if (await backend.available()) {
      try {
        return await backend.recognize(image);
      } catch {
        // 该后端对此图失败，继续尝试链上下一个
      }
    }
  }
  throw new Error("所有 OCR 后端均不可用或识别失败");
}
