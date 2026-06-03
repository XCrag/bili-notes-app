#!/usr/bin/env node
// bili-notes CLI。两种模式：
//   完整闭环: bili-notes <BV|URL> [选项]
//   写作回归: bili-notes --write-only <series_root> <N>
// 写作模型经 Provider 抽象：--provider anthropic|openai-compat + --base-url + --model + --key。

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWriteRequest, writeNote } from "../src/writer.ts";
import { run } from "../src/orchestrator.ts";
import { extractBvid, flattenEpisodes } from "../src/ingest.ts";
import type { LLMConfig, ProviderKind } from "../src/llm/provider.ts";

interface ParsedArgs {
  writeOnly: boolean;
  dryRun: boolean;
  key?: string;
  model?: string;
  ocrModel?: string;
  provider?: string;
  baseUrl?: string;
  out?: string;
  episodes?: string;
  sessdata?: string;
  quality?: string;
  ffmpegPath?: string;
  paddleBin?: string;
  paddleModels?: string;
  positional: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { writeOnly: false, dryRun: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === "--write-only") parsed.writeOnly = true;
    else if (a === "--dry-run") parsed.dryRun = true;
    else if (a === "--key") parsed.key = argv[++i];
    else if (a === "--model") parsed.model = argv[++i];
    else if (a === "--ocr-model") parsed.ocrModel = argv[++i];
    else if (a === "--provider") parsed.provider = argv[++i];
    else if (a === "--base-url") parsed.baseUrl = argv[++i];
    else if (a === "--out") parsed.out = argv[++i];
    else if (a === "--episodes") parsed.episodes = argv[++i];
    else if (a === "--sessdata") parsed.sessdata = argv[++i];
    else if (a === "--quality") parsed.quality = argv[++i];
    else if (a === "--ffmpeg") parsed.ffmpegPath = argv[++i];
    else if (a === "--paddle-bin") parsed.paddleBin = argv[++i];
    else if (a === "--paddle-models") parsed.paddleModels = argv[++i];
    else if (!a.startsWith("--")) parsed.positional.push(a);
  }
  return parsed;
}

// 从参数/环境变量组装 LLM 配置；无 key 返回 undefined（跳过写作）。
function resolveLLMConfig(args: ParsedArgs): LLMConfig | undefined {
  const apiKey = args.key ?? process.env.ANTHROPIC_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
  if (!apiKey) return undefined;
  const provider: ProviderKind = args.provider === "openai-compat" ? "openai-compat" : "anthropic";
  const model = args.model ?? (provider === "anthropic" ? "claude-sonnet-4-6" : "gpt-4o-mini");
  return { provider, apiKey, model, baseURL: args.baseUrl };
}

// 云 OCR 的 LLM 配置：复用写作的 provider/key/baseURL，仅模型换成视觉模型（--ocr-model）。
// 内核 ocrLlm 支持完全独立配置，此处接入层先做"同 key 换模型"的最简形态。
function resolveOcrLLMConfig(args: ParsedArgs): LLMConfig | undefined {
  const apiKey = args.key ?? process.env.ANTHROPIC_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
  if (!apiKey || !args.ocrModel) return undefined;
  const provider: ProviderKind = args.provider === "openai-compat" ? "openai-compat" : "anthropic";
  return { provider, apiKey, model: args.ocrModel, baseURL: args.baseUrl };
}

// 从 view 解析"第 N 集"的标题。复用 flattenEpisodes 作为编号与标题的单一事实源，
// 避免重复实现合集/多P/单P 的差异逻辑，并与完整闭环（orchestrator）行为保持一致。
function resolveEpisodeTitle({ view, index }: { view: any; index: number }): string | null {
  return flattenEpisodes(view).find((e) => e.index === index)?.title ?? null;
}

async function runWriteOnly(args: ParsedArgs): Promise<void> {
  const rootArg = args.positional[0];
  const indexStr = args.positional[1];
  if (!rootArg || !indexStr) {
    printUsage();
    process.exit(2);
  }
  const seriesRoot = resolve(rootArg);
  const index = Number(indexStr);
  if (!Number.isInteger(index) || index < 1) {
    console.error(`第 N 集必须是正整数，得到: ${indexStr}`);
    process.exit(2);
  }

  const viewPath = join(seriesRoot, "series-view.json");
  if (!existsSync(viewPath)) {
    console.error(`缺少 ${viewPath}`);
    process.exit(1);
  }
  const view = JSON.parse(await readFile(viewPath, "utf8"));
  const title = resolveEpisodeTitle({ view, index });
  if (!title) {
    console.error(`series-view.json 里找不到第 ${index} 集`);
    process.exit(1);
  }

  const ocrPath = join(seriesRoot, "assets", "ocr", `${index}.txt`);
  if (!existsSync(ocrPath)) {
    console.error(`缺少 OCR 文件: ${ocrPath}（先跑 bilibili-series-notes 生成）`);
    process.exit(1);
  }
  const ocrText = await readFile(ocrPath, "utf8");
  if (!ocrText.trim()) {
    console.error(`OCR 文件为空: ${ocrPath}`);
    process.exit(1);
  }

  const seriesTag = basename(seriesRoot);
  const input = { index, title, seriesTag, ocrText };

  if (args.dryRun) {
    const { system, user } = buildWriteRequest(input);
    console.log("===== SYSTEM PROMPT =====\n");
    console.log(system);
    console.log("\n\n===== USER MESSAGE（前 1500 字）=====\n");
    console.log(user.slice(0, 1500));
    console.error(`\n[dry-run] 第 ${index} 集《${title}》｜OCR ${ocrText.length} 字｜未调用 API`);
    return;
  }

  const llm = resolveLLMConfig(args);
  if (!llm) {
    console.error("缺少 API key：用 --key 传入，或设置环境变量 ANTHROPIC_API_KEY / OPENAI_API_KEY");
    process.exit(1);
  }

  console.error(`✍️  生成第 ${index} 集《${title}》…（${llm.provider}:${llm.model}，流式）\n`);
  const md = await writeNote(input, {
    llm,
    onDelta: (t) => process.stdout.write(t),
  });

  const outPath = args.out
    ? resolve(args.out)
    : join(seriesRoot, "episodes", `${String(index).padStart(2, "0")}-draft.md`);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, md.endsWith("\n") ? md : md + "\n", "utf8");
  console.error(`\n\n✅ 已写出 ${outPath}`);
}

// 完整闭环：BV/URL → 素材 → （有写作配置则）写作。sidecar 相对本文件定位到 ../bin-native/。
async function runFull(args: ParsedArgs): Promise<void> {
  const input = args.positional[0];
  if (!input) {
    printUsage();
    process.exit(2);
  }
  const bvid = extractBvid(input);
  if (!bvid) {
    console.error(`无法从输入识别 BV 号: ${input}`);
    process.exit(1);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const projectRoot = resolve(here, "..");
  const extractorBin = join(projectRoot, "bin-native", "extract_frame");
  const ocrBin = join(projectRoot, "bin-native", "ocr_json");
  if (!existsSync(extractorBin) || !existsSync(ocrBin)) {
    console.error("缺少 mac sidecar，请先运行: pnpm build:native");
    process.exit(1);
  }

  const out = args.out ? resolve(args.out) : resolve("out", bvid);
  const llm = resolveLLMConfig(args);
  if (!llm) {
    console.error(
      "⚠️  未检测到写作模型配置（需 --provider/--base-url/--model/--key 或环境变量 ANTHROPIC_API_KEY/OPENAI_API_KEY）——本次仅产素材、跳过写作。",
    );
  }
  await run({
    bvid,
    out,
    episodes: args.episodes,
    quality: args.quality ?? "720p",
    sessdata: args.sessdata ?? process.env.BILI_SESSDATA,
    llm,
    backends: {
      swiftBin: extractorBin,
      ffmpegPath: args.ffmpegPath,
      visionBin: ocrBin,
      paddleBin: args.paddleBin,
      paddleModelDir: args.paddleModels,
      ocrLlm: resolveOcrLLMConfig(args),
    },
    createdAt: new Date().toISOString(),
    log: (m) => console.error(m),
    onEvent: (e) => {
      if (e.type === "writer-delta") process.stdout.write(e.text);
    },
  });
  console.error(`\n✅ 完成。产物目录: ${out}`);
}

function printUsage(): void {
  console.error("用法:");
  console.error(
    "  完整闭环: pnpm cli <BV|URL> [--episodes 1,3] [--quality max|1080p|720p|480p] [--sessdata SD] [写作模型选项] [--out DIR]",
  );
  console.error(
    "  写作回归: pnpm cli --write-only <series_root> <N> [--dry-run] [写作模型选项] [--out FILE]",
  );
  console.error("  写作模型选项: --provider anthropic|openai-compat  --base-url URL  --model NAME  --key KEY");
  console.error("  云 OCR 选项(可选): --ocr-model 视觉模型名  (复用上面的 provider/base-url/key，仅模型不同，用于非 mac 或本地 OCR 不可用时)");
  console.error("  本地后端选项(可选): --ffmpeg FFMPEG  --paddle-bin PADDLE_JSON  --paddle-models MODELS_DIR  (Win/Linux 跨平台抽帧/OCR；mac 默认用内置 swift+vision)");
  console.error(
    "    DeepSeek 示例: --provider openai-compat --base-url https://api.deepseek.com/v1 --model deepseek-chat --key sk-...",
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.writeOnly) {
    await runWriteOnly(args);
    return;
  }
  if (args.positional[0]) {
    await runFull(args);
    return;
  }
  printUsage();
  process.exit(2);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("✗ 失败:", msg);
  process.exit(1);
});
