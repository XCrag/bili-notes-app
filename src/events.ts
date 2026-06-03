// 进度事件协议：内核 orchestrator 发出 → bin/job-runner 转成 JSON 行 → Rust 解析 → 前端 Channel。
// 这是桌面壳与内核之间的唯一契约。

export type ProgressStage = "acquire" | "sample" | "ocr" | "writer";

export type ProgressEvent =
  | { type: "job"; title: string; episodes: number[] }
  | { type: "stage"; episode: number; stage: ProgressStage; status: "start" | "done"; detail?: string }
  | { type: "writer-delta"; episode: number; text: string }
  | { type: "episode-done"; episode: number; note?: string }
  | { type: "error"; episode?: number; message: string };
