import { mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { fetchView, flattenEpisodes, parseEpisodeFilter, type EpisodeSource } from "./ingest.ts";
import { QUALITY_TIERS, fetchPlayUrl, downloadVideo, type QualityTier } from "./acquire.ts";
import { fetchVideoshot, fallbackTimes, probeVideo, extractFrames } from "./sample.ts";
import { type OcrLine, type OcrBackend } from "./ocr/index.ts";
import type { FrameExtractor } from "./frame/index.ts";
import { selectFrameExtractor, selectOcrBackend, type BackendConfig } from "./backends.ts";
import { writeNote } from "./writer.ts";
import {
  writeJob,
  writeEpisode,
  readEpisode,
  episodeDir,
  episodeSlug,
} from "./manifest/index.ts";
import { emptyStages, type EpisodeManifest } from "./manifest/types.ts";
import type { ProgressEvent } from "./events.ts";
import type { LLMConfig } from "./llm/provider.ts";

// orchestrator：串联 ingest → acquire → sample → ocr → writer。
// 以 manifest 的 stages 字段做断点续传：每阶段完成即落盘，重跑跳过已完成阶段。
// 不直接写 stdout —— 只发结构化事件（onEvent）+ 文本日志（log），由消费方决定呈现。

export interface RunOptions {
  bvid: string;
  out: string;
  episodes?: string;
  quality?: string;
  sessdata?: string;
  /** 没有则跳过写作阶段（素材仍会产出） */
  llm?: LLMConfig;
  seriesTag?: string;
  /** 抽帧/OCR 后端路径配置（由调用方按平台注入，selectFrameExtractor/selectOcrBackend 据此选后端） */
  backends: BackendConfig;
  /** 由调用方注入，内核不取系统时间 */
  createdAt: string;
  /** 文本日志（CLI 用 console.error 显示） */
  log?: (msg: string) => void;
  /** 结构化进度事件（桌面壳 / 流式写作用） */
  onEvent?: (e: ProgressEvent) => void;
  /** 成功生成笔记后删除 video.mp4 回收磁盘（GUI 分发默认开启；written 已落盘，重跑会早退不重下） */
  cleanupVideo?: boolean;
}

interface OcrFrameRecord {
  frame: string;
  lines: OcrLine[];
}

function ocrFramesToText(frames: OcrFrameRecord[]): string {
  return frames
    .map((f) => f.lines.map((l) => l.text).join("\n"))
    .filter((s) => s.trim().length > 0)
    .join("\n\n");
}

// 帧文件名形如 t1224.0.jpg，必须按数字排序（字典序会把 t1224 排到 t2 前面）。
function sortFrameFiles(files: string[]): string[] {
  return files
    .filter((f) => f.startsWith("t") && f.endsWith(".jpg"))
    .sort((a, b) => parseFloat(a.slice(1)) - parseFloat(b.slice(1)));
}

// 把常见技术错误特征翻译成用户可懂的中文提示；未命中返回 null（保留原始技术信息）。
// 覆盖 B 站接口与 LLM 接口的典型失败（鉴权/风控/限流/网络），让分发后的普通用户能自助判断处置。
function humanizeHint(text: string): string | null {
  const t = text.toLowerCase();
  if (/\b403\b/.test(text)) return "访问被拒绝：可能需要登录，或 B 站 SESSDATA 已失效（请在设置中更新）";
  if (/\b412\b/.test(text)) return "请求被 B 站风控拦截：请稍后重试，或在设置中配置有效的 SESSDATA";
  if (/\b401\b/.test(text)) return "身份验证失败：API Key 可能无效或已过期（请在设置中检查）";
  if (/\b429\b/.test(text)) return "请求过于频繁被限流：请稍后再试";
  if (t.includes("etimedout") || t.includes("timed out") || t.includes("timeout")) return "网络连接超时：请检查网络后重试";
  if (t.includes("enotfound") || t.includes("eai_again")) return "无法连接服务器：请检查网络或 DNS 设置";
  if (t.includes("econnreset") || t.includes("econnrefused")) return "网络连接被中断：请检查网络或代理设置";
  return null;
}

// 从 unknown error 提取可读消息，并尽量带上底层 cause。
// undici fetch 的错误 message 常只是笼统的 "fetch failed"，真正根因（ETIMEDOUT/ENOTFOUND 等）藏在 err.cause。
// 命中已知错误特征时前置一句用户可懂的处置建议，原始技术信息保留在括号内供排障/日志。
export function describeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  let full = msg;
  if (err instanceof Error && err.cause != null) {
    const cause = err.cause as { message?: string; code?: string };
    const detail = cause.message ?? cause.code ?? String(err.cause);
    if (detail && !msg.includes(detail)) full = `${msg}（根因：${detail}）`;
  }
  const hint = humanizeHint(full);
  return hint ? `${hint}（详情：${full}）` : full;
}

export async function run(opts: RunOptions): Promise<void> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const emit = opts.onEvent ?? (() => {});

  const view = await fetchView(opts.bvid);
  const allEps = flattenEpisodes(view);
  const picked = parseEpisodeFilter({ expr: opts.episodes, total: allEps.length });
  const title: string = view?.data?.title ?? opts.bvid;
  const seriesTag = opts.seriesTag ?? opts.bvid;

  log(`系列《${title}》共 ${allEps.length} 集，本次处理 ${picked.length} 集: [${picked.join(", ")}]`);
  emit({ type: "job", title, episodes: picked });

  await writeJob({
    out: opts.out,
    job: {
      bvid: opts.bvid,
      title,
      source: "bilibili",
      createdAt: opts.createdAt,
      episodes: picked.map(episodeSlug),
    },
  });

  const tier = QUALITY_TIERS[opts.quality ?? "720p"] ?? QUALITY_TIERS["720p"]!;
  const extractor = selectFrameExtractor(opts.backends);
  const ocr = await selectOcrBackend(opts.backends);

  try {
    for (const idx of picked) {
      const ep = allEps.find((e) => e.index === idx);
      if (!ep) {
        log(`[${idx}] 跳过：集列表中找不到`);
        continue;
      }
      try {
        await processEpisode({ ep, opts, tier, extractor, ocr, seriesTag, log, emit });
      } catch (err) {
        const msg = describeError(err);
        log(`[${idx}] 失败：${msg}（其余集继续）`);
        emit({ type: "error", episode: idx, message: msg });
      }
    }
  } finally {
    // 常驻进程后端（paddle）整 job 复用同一进程，全部 episode 处理完才关闭回收，避免逐集重启；
    // 无状态后端（vision/cloud）无 close，可选链 no-op。
    await ocr.close?.();
  }
}

async function processEpisode({
  ep,
  opts,
  tier,
  extractor,
  ocr,
  seriesTag,
  log,
  emit,
}: {
  ep: EpisodeSource;
  opts: RunOptions;
  tier: QualityTier;
  extractor: FrameExtractor;
  ocr: OcrBackend;
  seriesTag: string;
  log: (msg: string) => void;
  emit: (e: ProgressEvent) => void;
}): Promise<void> {
  const n = ep.index;
  const dir = episodeDir({ out: opts.out, index: n });
  await mkdir(dir, { recursive: true });

  const videoPath = join(dir, "video.mp4");
  const framesDir = join(dir, "frames");
  const ocrPath = join(dir, "ocr.json");
  const notePath = join(dir, "note.md");

  const mani: EpisodeManifest =
    (await readEpisode({ out: opts.out, index: n })) ?? {
      index: n,
      bvid: ep.bvid,
      cid: ep.cid,
      title: ep.title,
      duration: ep.duration,
      stages: emptyStages(),
      artifacts: {},
    };

  // 整集已完成（笔记已写）则直接返回：省去对已完成集的重复 IO，也避免重跑时因 video.mp4
  // 被空间回收（cleanupVideo）而触发无谓重下。原 writer 阶段的 written 检查上提至此统一处理。
  if (mani.stages.written) {
    log(`[${n}] 已完成，跳过`);
    emit({ type: "stage", episode: n, stage: "writer", status: "done", detail: "已存在" });
    emit({ type: "episode-done", episode: n, note: notePath });
    return;
  }

  // acquire：下载 + 解码自检 + 失败降级重抓
  emit({ type: "stage", episode: n, stage: "acquire", status: "start" });
  if (!mani.stages.acquired || !existsSync(videoPath)) {
    log(`[${n}] 下载视频…`);
    const primary = await fetchPlayUrl({
      bvid: ep.bvid,
      cid: ep.cid,
      qn: tier.qn,
      fourk: tier.fourk,
      sessdata: opts.sessdata,
    });
    await downloadVideo({ mediaUrl: primary, outPath: videoPath, sessdata: opts.sessdata });
    const ok = await probeVideo({ extractor, videoPath, duration: ep.duration });
    if (!ok) {
      log(`[${n}] 解码自检失败，降级画质重抓…`);
      const fb = await fetchPlayUrl({
        bvid: ep.bvid,
        cid: ep.cid,
        qn: tier.fbQn,
        fourk: tier.fbFourk,
        sessdata: opts.sessdata,
      });
      await downloadVideo({ mediaUrl: fb, outPath: videoPath, sessdata: opts.sessdata });
    }
    mani.stages.acquired = true;
    mani.artifacts.video = "video.mp4";
    await writeEpisode({ out: opts.out, episode: mani });
  }
  emit({ type: "stage", episode: n, stage: "acquire", status: "done" });

  // sample：videoshot 索引 / fallback 均匀采样 → 抽帧
  emit({ type: "stage", episode: n, stage: "sample", status: "start" });
  let frameCount = 0;
  if (!mani.stages.sampled) {
    log(`[${n}] 抽帧…`);
    let times = await fetchVideoshot({ bvid: ep.bvid, cid: ep.cid });
    if (times.length === 0) times = fallbackTimes({ duration: ep.duration });
    const frames = await extractFrames({ extractor, videoPath, framesDir, times });
    frameCount = frames.length;
    log(`[${n}] 抽出 ${frameCount} 帧`);
    mani.stages.sampled = true;
    mani.artifacts.frames = "frames/";
    await writeEpisode({ out: opts.out, episode: mani });
  } else if (existsSync(framesDir)) {
    frameCount = sortFrameFiles(await readdir(framesDir)).length;
  }
  emit({ type: "stage", episode: n, stage: "sample", status: "done", detail: `${frameCount} 帧` });

  // ocr：逐帧识别 → ocr.json
  emit({ type: "stage", episode: n, stage: "ocr", status: "start" });
  if (!mani.stages.ocr) {
    log(`[${n}] OCR…`);
    const files = sortFrameFiles(await readdir(framesDir));
    const records: OcrFrameRecord[] = [];
    // 连续失败熔断：偶发单帧失败记空行跳过即可，但 key 欠费/断网/限流等"系统性失败"会让每帧都失败，
    // 一味记空行将产出整集空 OCR 却标记成功（掩盖故障）。连续失败达阈值即中断，留待修复后重跑续传。
    // 阈值取 min(5, 总帧数)：大集连错 5 帧即判定系统性、提前止损；极小集则全部失败才中断。
    let consecutiveErrors = 0;
    const failStreakLimit = Math.min(5, files.length);
    for (const f of files) {
      try {
        const lines = await ocr.recognize(join(framesDir, f));
        records.push({ frame: f, lines });
        consecutiveErrors = 0;
      } catch (err) {
        // 单帧失败（云端超时/限流比本地 swift 更易发生）记空行后跳过，与 extractFrames 的单帧容错策略一致。
        records.push({ frame: f, lines: [] });
        log(`[${n}] 帧 ${f} OCR 失败，跳过：${describeError(err)}`);
        if (++consecutiveErrors >= failStreakLimit) {
          // 此处 throw 时 ocr.json 尚未写、stages.ocr 未置 true，故重跑会重新 OCR、不会跳过。
          throw new Error(
            `OCR 连续 ${consecutiveErrors} 帧失败，疑似系统性故障（网络/API Key/限流），已中断整集；请排查后重跑续传`,
          );
        }
      }
    }
    await writeFile(ocrPath, JSON.stringify(records, null, 2) + "\n", "utf8");
    mani.stages.ocr = true;
    mani.artifacts.ocr = "ocr.json";
    await writeEpisode({ out: opts.out, episode: mani });
    log(`[${n}] OCR 完成，${records.length} 帧`);
  }
  emit({ type: "stage", episode: n, stage: "ocr", status: "done" });

  // writer：无 key 则跳过（素材已就绪，补 key 重跑即可续上）
  emit({ type: "stage", episode: n, stage: "writer", status: "start" });
  if (!opts.llm) {
    log(`[${n}] 未配置写作模型，跳过写作（素材已就绪，可补配置重跑续上）`);
    emit({ type: "stage", episode: n, stage: "writer", status: "done", detail: "跳过(无模型配置)" });
    emit({ type: "episode-done", episode: n });
    return;
  }
  log(`[${n}] 写作…`);
  const records = JSON.parse(await readFile(ocrPath, "utf8")) as OcrFrameRecord[];
  const ocrText = ocrFramesToText(records);
  const md = await writeNote(
    { index: n, title: ep.title, seriesTag, ocrText },
    { llm: opts.llm, onDelta: (t) => emit({ type: "writer-delta", episode: n, text: t }) },
  );
  await writeFile(notePath, md.endsWith("\n") ? md : md + "\n", "utf8");
  mani.stages.written = true;
  mani.artifacts.note = "note.md";
  await writeEpisode({ out: opts.out, episode: mani });
  log(`[${n}] 笔记已写出: ${notePath}`);
  // 笔记已生成，video.mp4（单集可达数十/上百 MB）不再需要；开启回收时删除以控磁盘占用。
  if (opts.cleanupVideo) await rm(videoPath, { force: true }).catch(() => {});
  emit({ type: "stage", episode: n, stage: "writer", status: "done" });
  emit({ type: "episode-done", episode: n, note: notePath });
}
