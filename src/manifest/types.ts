// manifest 契约：一个系列一份 job.json，每集一份 episode.json。
// 设计要点：episode.index 是全局唯一权威序号（1..N），由 ingest 阶段一次性拍平写入，
// 下游所有阶段只认 index，不再从 B 站的 page.page 推断——结构上根治合集编号 bug。

export interface JobManifest {
  bvid: string;
  title: string;
  source: "bilibili";
  /** 由调用方注入（内核不读系统时间，保证可复现/可缓存） */
  createdAt: string;
  /** episode 目录名列表，两位补零，如 ["01", "02"] */
  episodes: string[];
}

export type StageName = "acquired" | "sampled" | "ocr" | "written";

export type StageFlags = Record<StageName, boolean>;

export interface EpisodeArtifacts {
  video?: string;
  frames?: string;
  ocr?: string;
  note?: string;
}

export interface EpisodeManifest {
  /** 全局唯一序号 1..N，唯一权威。产物命名、写作、校验全部以它为准 */
  index: number;
  bvid: string;
  cid: number;
  title: string;
  /** 秒 */
  duration: number;
  /** 各阶段完成标记，支撑断点续传 */
  stages: StageFlags;
  artifacts: EpisodeArtifacts;
}

export function emptyStages(): StageFlags {
  return { acquired: false, sampled: false, ocr: false, written: false };
}
