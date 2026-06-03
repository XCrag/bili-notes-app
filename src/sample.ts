import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fetchJson } from "./http.ts";
import type { FrameExtractor } from "./frame/index.ts";

// sample：决定抽哪些时间点并调抽帧后端。移植自 build_highres_frames.sh。
// 抽帧实现经 FrameExtractor 注入（mac swift / 跨平台 ffmpeg），本模块不绑定具体后端。

/** 拉 videoshot 时间索引（B 站官方关键帧时间点，秒）。可能为空，需 fallback。 */
export async function fetchVideoshot({
  bvid,
  cid,
}: {
  bvid: string;
  cid: number;
}): Promise<number[]> {
  const url = `https://api.bilibili.com/x/player/videoshot?bvid=${bvid}&cid=${cid}&index=1`;
  const json: any = await fetchJson(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  const index: number[] = json?.data?.index ?? [];
  return [...new Set(index)].sort((a, b) => a - b);
}

/** videoshot 无索引时按总时长均匀采样。 */
export function fallbackTimes({
  duration,
  samples = 18,
}: {
  duration: number;
  samples?: number;
}): number[] {
  if (duration <= 0) return [];
  if (samples < 2) return [0];
  const step = duration / samples;
  return Array.from({ length: samples }, (_, i) => Math.round(i * step * 10) / 10);
}

/** 下载后解码自检：抽一帧测试，失败说明视频损坏（需降级重抓）。 */
export async function probeVideo({
  extractor,
  videoPath,
  duration,
}: {
  extractor: FrameExtractor;
  videoPath: string;
  duration: number;
}): Promise<boolean> {
  const probeT = Math.min(10, Math.max(0, duration));
  const tmp = join(tmpdir(), `bili-probe-${process.pid}-${Math.round(probeT)}.jpg`);
  try {
    await extractor.extractFrame({ videoPath, outPath: tmp, seconds: probeT });
    return true;
  } catch {
    return false;
  } finally {
    // probe 临时帧仅用于解码自检，无论成败都删除，避免在系统临时目录堆积。
    await rm(tmp, { force: true });
  }
}

/** 按时间点抽帧到 framesDir，返回成功产出的图片路径。单帧失败跳过，不中断整集。 */
export async function extractFrames({
  extractor,
  videoPath,
  framesDir,
  times,
}: {
  extractor: FrameExtractor;
  videoPath: string;
  framesDir: string;
  times: number[];
}): Promise<string[]> {
  await mkdir(framesDir, { recursive: true });
  const produced: string[] = [];
  for (const t of times) {
    const out = join(framesDir, `t${t}.jpg`);
    try {
      await extractor.extractFrame({ videoPath, outPath: out, seconds: t });
      produced.push(out);
    } catch {
      // 单帧抽取失败跳过
    }
  }
  return produced;
}
