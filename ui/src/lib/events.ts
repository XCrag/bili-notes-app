// 基础进度事件与内核 src/events.ts 保持同步（ui 是独立 vite 项目，不直接 import 内核）。
// download-* 为 Rust 下载器（src-tauri/binaries.rs）在 job 起始阶段额外发出的事件，
// 经同一 Channel 与处理事件混流，仅前端接收（内核 TS 不产生），故只在此前端副本中追加。
export type ProgressStage = "acquire" | "sample" | "ocr" | "writer";

export type ProgressEvent =
  | { type: "job"; title: string; episodes: number[] }
  | { type: "stage"; episode: number; stage: ProgressStage; status: "start" | "done"; detail?: string }
  | { type: "writer-delta"; episode: number; text: string }
  | { type: "episode-done"; episode: number; note?: string }
  | { type: "error"; episode?: number; message: string }
  | { type: "download-start"; name: string; total: number | null }
  | { type: "download-progress"; name: string; downloaded: number; total: number | null }
  | { type: "download-extract"; name: string }
  | { type: "download-done"; name: string };
