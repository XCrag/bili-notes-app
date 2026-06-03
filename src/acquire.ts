import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { downloadWithStallTimeout, fetchJson } from "./http.ts";

// acquire：调 playurl 拿媒体地址并下载。移植自 build_highres_frames.sh 的下载逻辑。
// 关键约束：下载必须带 Referer，否则 B 站返回 403。高画质需登录 cookie(SESSDATA)。

const REFERER = "https://www.bilibili.com/";
const UA = "Mozilla/5.0";

export interface QualityTier {
  qn: number;
  fourk: number;
  /** 解码失败时回退的次选档 */
  fbQn: number;
  fbFourk: number;
}

// qn: 16=360P 32=480P 64=720P 80=1080P 120=4K
export const QUALITY_TIERS: Record<string, QualityTier> = {
  max: { qn: 120, fourk: 1, fbQn: 80, fbFourk: 0 },
  "1080p": { qn: 80, fourk: 0, fbQn: 64, fbFourk: 0 },
  "720p": { qn: 64, fourk: 0, fbQn: 32, fbFourk: 0 },
  "480p": { qn: 32, fourk: 0, fbQn: 16, fbFourk: 0 },
};

function biliHeaders(sessdata?: string): Record<string, string> {
  const h: Record<string, string> = { Referer: REFERER, "User-Agent": UA };
  if (sessdata) h["Cookie"] = `SESSDATA=${sessdata}`;
  return h;
}

export async function fetchPlayUrl({
  bvid,
  cid,
  qn,
  fourk,
  sessdata,
}: {
  bvid: string;
  cid: number;
  qn: number;
  fourk: number;
  sessdata?: string;
}): Promise<string> {
  const url = `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=${qn}&fnval=0&fnver=0&fourk=${fourk}`;
  const json: any = await fetchJson(url, { headers: biliHeaders(sessdata) });
  const media: string | undefined = json?.data?.durl?.[0]?.url;
  if (!media) {
    throw new Error(`playurl 无可用地址 (code=${json?.code} ${json?.message ?? ""})`);
  }
  return media;
}

export async function downloadVideo({
  mediaUrl,
  outPath,
  sessdata,
}: {
  mediaUrl: string;
  outPath: string;
  sessdata?: string;
}): Promise<void> {
  await mkdir(dirname(outPath), { recursive: true });
  await downloadWithStallTimeout({ url: mediaUrl, outPath, headers: biliHeaders(sessdata) });
}
