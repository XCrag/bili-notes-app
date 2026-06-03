import { join } from "node:path";
import { run, describeError } from "../src/orchestrator.ts";
import type { ProgressEvent } from "../src/events.ts";
import type { LLMConfig, ProviderKind } from "../src/llm/provider.ts";

// 桌面壳的内核入口：进度以 JSON 行写 stdout（Rust 逐行解析转 Channel），
// 文本日志走 stderr。用 esbuild 打包成 dist/core.cjs，由 Tauri Rust 端 spawn `node core.cjs` 调用。

function emit(e: ProgressEvent): void {
  process.stdout.write(JSON.stringify(e) + "\n");
}

interface JobArgs {
  bvid: string;
  out: string;
  episodes?: string;
  quality?: string;
  sessdata?: string;
  provider?: string;
  baseURL?: string;
  apiKey?: string;
  model?: string;
  /** 云 OCR 视觉模型名（复用写作 provider/key/baseURL，仅模型不同）；空则不启用云 OCR */
  ocrModel?: string;
}

function parseArgs(argv: string[]): JobArgs {
  const bvid = argv[0] ?? "";
  const out = argv[1] ?? "";
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    bvid,
    out,
    episodes: get("--episodes"),
    quality: get("--quality"),
    sessdata: get("--sessdata"),
    provider: get("--provider"),
    baseURL: get("--base-url"),
    apiKey: get("--key"),
    model: get("--model"),
    ocrModel: get("--ocr-model"),
  };
}

function buildLLM(args: JobArgs): LLMConfig | undefined {
  if (!args.apiKey) return undefined;
  const provider: ProviderKind = args.provider === "openai-compat" ? "openai-compat" : "anthropic";
  const model = args.model ?? (provider === "anthropic" ? "claude-sonnet-4-6" : "gpt-4o-mini");
  return { provider, apiKey: args.apiKey, model, baseURL: args.baseURL };
}

// 云 OCR 的 LLM 配置：复用写作的 provider/key/baseURL，仅模型换成视觉模型（args.ocrModel）。
// 内核 ocrLlm 本身支持完全独立配置，此处接入层先做"同 key 换模型"的最简形态。
function buildOcrLLM(args: JobArgs): LLMConfig | undefined {
  if (!args.apiKey || !args.ocrModel) return undefined;
  const provider: ProviderKind = args.provider === "openai-compat" ? "openai-compat" : "anthropic";
  return { provider, apiKey: args.apiKey, model: args.ocrModel, baseURL: args.baseURL };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // 敏感凭据优先从 env 读取（桌面壳经 BN_API_KEY/BN_SESSDATA 注入，避免 argv 在 ps/proc 明文可见）；
  // argv 兜底兼容直接 CLI 调用。读入 args 后立即从自身 env 抹除，
  // 防止默认继承泄漏给 run() 内 spawn 的 swift/ffmpeg/paddle 孙进程。
  args.apiKey = process.env.BN_API_KEY ?? args.apiKey;
  args.sessdata = process.env.BN_SESSDATA ?? args.sessdata;
  delete process.env.BN_API_KEY;
  delete process.env.BN_SESSDATA;
  if (!args.bvid || !args.out) {
    emit({
      type: "error",
      message:
        "用法: core <bvid> <out> [--episodes][--quality][--sessdata][--provider][--base-url][--key][--model]",
    });
    process.exit(2);
  }

  // sidecar 路径由 Rust 通过 BN_NATIVE_DIR 注入；fallback 到 cwd/bin-native
  const nativeDir = process.env.BN_NATIVE_DIR ?? join(process.cwd(), "bin-native");

  try {
    await run({
      bvid: args.bvid,
      out: args.out,
      episodes: args.episodes,
      quality: args.quality ?? "720p",
      sessdata: args.sessdata,
      llm: buildLLM(args),
      backends: {
        swiftBin: join(nativeDir, "extract_frame"),
        // ffmpeg / paddle 路径由 Rust 下载器经 env 注入（P3.2）。mac 走 swift+vision，这些 env 为空、
        // 责任链按 available() 自动跳过；Win/Linux 下载就绪后注入真实路径，命中 ffmpeg 抽帧 + paddle OCR。
        ffmpegPath: process.env.FFMPEG_PATH,
        visionBin: join(nativeDir, "ocr_json"),
        paddleBin: process.env.PADDLE_BIN,
        paddleModelDir: process.env.PADDLE_MODELS,
        ocrLlm: buildOcrLLM(args),
      },
      createdAt: new Date().toISOString(),
      log: (m) => process.stderr.write(m + "\n"),
      onEvent: emit,
      // 桌面壳（分发场景）默认回收 video.mp4：普通用户极少重跑同一集，自动省磁盘更符合成品体验。
      cleanupVideo: true,
    });
  } catch (err) {
    emit({ type: "error", message: describeError(err) });
    process.exit(1);
  }
}

main();
