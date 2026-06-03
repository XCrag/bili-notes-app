import type { ProgressEvent, ProgressStage } from "./events";

// 单集的 UI 状态。由 applyEvent 从进度事件流增量更新。
export interface EpisodeState {
  episode: number;
  currentStage: ProgressStage | null;
  stageStatus: "start" | "done" | null;
  stageDetail: string;
  writerContent: string;
  isDone: boolean;
  notePath?: string;
  error?: string;
}

export function newEpisodeState(episode: number): EpisodeState {
  return {
    episode,
    currentStage: null,
    stageStatus: null,
    stageDetail: "",
    writerContent: "",
    isDone: false,
  };
}

// 确保 map 中存在该集并返回（Vue reactive 场景下务必返回 map.get 的代理，而非原始对象）。
function ensure(map: Map<number, EpisodeState>, n: number): EpisodeState {
  if (!map.has(n)) map.set(n, newEpisodeState(n));
  return map.get(n)!;
}

// 把一个进度事件应用到状态 map（原地更新）。
export function applyEvent(map: Map<number, EpisodeState>, e: ProgressEvent): void {
  switch (e.type) {
    case "job":
      for (const n of e.episodes) ensure(map, n);
      break;
    case "stage": {
      const ep = ensure(map, e.episode);
      ep.currentStage = e.stage;
      ep.stageStatus = e.status;
      if (e.detail) ep.stageDetail = e.detail;
      break;
    }
    case "writer-delta": {
      const ep = ensure(map, e.episode);
      ep.writerContent += e.text;
      break;
    }
    case "episode-done": {
      const ep = ensure(map, e.episode);
      ep.isDone = true;
      ep.notePath = e.note;
      break;
    }
    case "error":
      if (e.episode != null) ensure(map, e.episode).error = e.message;
      break;
  }
}

// 步骤条用：四个阶段的固定顺序与中文标签。
export const STAGES: { id: ProgressStage; label: string }[] = [
  { id: "acquire", label: "下载" },
  { id: "sample", label: "抽帧" },
  { id: "ocr", label: "OCR" },
  { id: "writer", label: "写作" },
];

// 判断某阶段相对当前状态的呈现态。
export function stageStatusOf(
  state: EpisodeState,
  stageId: ProgressStage,
): "pending" | "active" | "completed" {
  if (state.isDone) return "completed";
  const cur = STAGES.findIndex((s) => s.id === state.currentStage);
  const target = STAGES.findIndex((s) => s.id === stageId);
  if (cur === -1) return "pending";
  if (target < cur) return "completed";
  if (target === cur) return state.stageStatus === "done" ? "completed" : "active";
  return "pending";
}

// ── 依赖二进制（paddle/ffmpeg）首次下载的 UI 状态 ───────────────────────────
// job 级（非 per-episode），由 Rust 下载器的 download-* 事件在 job 起始阶段更新。
// mac 无需下载、此 map 始终为空，下载卡片不显示。
export type DownloadPhase = "downloading" | "extracting" | "done";

export interface DependencyDownloadState {
  name: string;
  phase: DownloadPhase;
  downloaded: number;
  total: number | null;
}

// 二进制内部名 → 用户可读标签（避免直接暴露 paddle/ffmpeg 这类内部标识）。
export const DEP_LABELS: Record<string, string> = {
  paddle: "中文 OCR 引擎",
  ffmpeg: "视频处理组件",
};

function ensureDep(map: Map<string, DependencyDownloadState>, name: string): DependencyDownloadState {
  if (!map.has(name)) map.set(name, { name, phase: "downloading", downloaded: 0, total: null });
  return map.get(name)!;
}

// 原地更新（对齐 applyEvent 的 reactive Map 模式）；非 download-* 事件不处理。
export function applyDownloadEvent(map: Map<string, DependencyDownloadState>, e: ProgressEvent): void {
  switch (e.type) {
    case "download-start": {
      const d = ensureDep(map, e.name);
      d.phase = "downloading";
      d.downloaded = 0;
      d.total = e.total;
      break;
    }
    case "download-progress": {
      const d = ensureDep(map, e.name);
      d.phase = "downloading";
      d.downloaded = e.downloaded;
      if (e.total != null) d.total = e.total;
      break;
    }
    case "download-extract":
      ensureDep(map, e.name).phase = "extracting";
      break;
    case "download-done":
      ensureDep(map, e.name).phase = "done";
      break;
  }
}

// 是否仍有未完成的依赖下载（父组件据此决定是否显示下载卡片）。
export function hasActiveDownloads(map: Map<string, DependencyDownloadState>): boolean {
  for (const d of map.values()) if (d.phase !== "done") return true;
  return false;
}

export function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
