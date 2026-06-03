// ingest：从 B 站 view API 拍平出集列表。
// 这是全局 index 的唯一产生处——多 P 用 page 字段、合集用拍平序号，下游只认此处的 index。

import { fetchJson } from "./http.ts";

export interface EpisodeSource {
  /** 全局 1..N，唯一权威 */
  index: number;
  bvid: string;
  cid: number;
  title: string;
  /** 秒 */
  duration: number;
}

/** 从输入（BV 号或任意 B 站 URL）提取 BV 号 */
export function extractBvid(input: string): string | null {
  const m = input.match(/BV[A-Za-z0-9]{8,}/);
  return m ? m[0] : null;
}

/**
 * 拍平集列表。纯函数，是编号的单一事实源。
 * - 合集(ugc_season)：按 sections[].episodes[] 拍平后的全局序号（i+1），标题取 episode.title，与上游 _list_episodes.sh 的 .key+1 一致。
 * - 多 P：用 pages[].page（本就连续），标题取 part。
 * - 单 P：标题优先取视频总标题 data.title（单 P 的 part 常是 UP 主内部命名，不够贴切），无总标题再回退 part。
 * 不依赖 ep.page.page（合集里每集独立 BV，其 page.page 常恒为 1，会导致编号错乱）。
 */
export function flattenEpisodes(view: any): EpisodeSource[] {
  const data = view?.data ?? {};
  const sections: any[] = data?.ugc_season?.sections ?? [];
  const seasonEps: any[] = sections.flatMap((s: any) => s?.episodes ?? []);

  if (seasonEps.length > 0) {
    return seasonEps.map((ep: any, i: number) => ({
      index: i + 1,
      bvid: ep?.bvid ?? data?.bvid ?? "",
      cid: ep?.page?.cid ?? 0,
      title: ep?.title ?? ep?.page?.part ?? `第${i + 1}集`,
      duration: ep?.page?.duration ?? 0,
    }));
  }

  const bvid: string = data?.bvid ?? "";
  const videoTitle: string = data?.title ?? "";
  const pages: any[] = data?.pages ?? [];
  // 单 P 视频的分 P 名（part）常是 UP 主内部命名（如"架构演进60"），不如视频总标题贴切；
  // 多 P 时各 part 才是有意义的单集标题，故仅单 P 时优先取视频总标题。
  const useVideoTitle = pages.length === 1 && videoTitle.length > 0;
  return pages.map((p: any) => ({
    index: p?.page,
    bvid,
    cid: p?.cid ?? 0,
    title: useVideoTitle ? videoTitle : (p?.part ?? `第${p?.page}集`),
    duration: p?.duration ?? 0,
  }));
}

/** 调 view API 拉取原始响应（无需登录） */
export async function fetchView(bvid: string): Promise<any> {
  const json: any = await fetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  if (json?.code !== 0) {
    throw new Error(`view API 返回 code=${json?.code} message=${json?.message ?? "unknown"}`);
  }
  return json;
}

/**
 * 解析集过滤表达式（沿用 BSN_EPISODES 语法）：
 * 空 → 全部；"6" → 第6集；"1,3,6"；"2-4"；"1-3,5,7-9"。
 * 越界/起点>终点/无法解析 → 抛错。结果去重升序。
 */
export function parseEpisodeFilter({ expr, total }: { expr?: string; total: number }): number[] {
  if (!expr || !expr.trim()) return Array.from({ length: total }, (_, i) => i + 1);
  const picked = new Set<number>();
  for (const seg of expr.split(/[,\s]+/).filter(Boolean)) {
    const range = seg.match(/^(\d+)-(\d+)$/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a > b) throw new Error(`集范围 ${seg} 起点大于终点`);
      if (a < 1 || b > total) throw new Error(`集范围 ${seg} 越界（共 ${total} 集）`);
      for (let i = a; i <= b; i++) picked.add(i);
    } else if (/^\d+$/.test(seg)) {
      const n = Number(seg);
      if (n < 1 || n > total) throw new Error(`集号 ${n} 越界（共 ${total} 集）`);
      picked.add(n);
    } else {
      throw new Error(`无法解析集表达式片段: ${seg}`);
    }
  }
  return [...picked].sort((a, b) => a - b);
}
