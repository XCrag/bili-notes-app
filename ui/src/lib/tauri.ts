import { invoke, Channel } from "@tauri-apps/api/core";
import { load } from "@tauri-apps/plugin-store";
import type { ProgressEvent } from "./events";

export type ProviderKind = "anthropic" | "openai-compat";

export interface JobArgs {
  bvid: string;
  out: string;
  episodes?: string;
  quality?: string;
  provider?: ProviderKind;
  baseURL?: string;
  model?: string;
  /** 云 OCR 视觉模型名（复用上方 provider/baseURL + 钥匙串中的 apiKey）；空=仅本地 OCR */
  ocrModel?: string;
}

// 经 Tauri Channel 接收内核进度事件流；invoke 在内核进程退出后 resolve。
export function startJob(args: JobArgs, onEvent: (e: ProgressEvent) => void): Promise<void> {
  const channel = new Channel<ProgressEvent>();
  channel.onmessage = onEvent;
  return invoke("start_job", { args, onEvent: channel });
}

// 从 BV 号或任意 B 站视频链接中提取 BV 号
export function extractBvid(input: string): string | null {
  const m = input.match(/BV[A-Za-z0-9]{8,}/);
  return m ? m[0] : null;
}

export interface Settings {
  provider: ProviderKind;
  model: string;
  baseURL: string;
  /** 云 OCR 视觉模型名；空=仅本地 OCR（mac Vision） */
  ocrModel: string;
}

// 常见服务预置（一键填 baseURL + 建议 model）。openai-compat 覆盖绝大多数。
export interface ProviderPreset {
  label: string;
  provider: ProviderKind;
  baseURL: string;
  model: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { label: "Claude", provider: "anthropic", baseURL: "", model: "claude-sonnet-4-6" },
  { label: "OpenAI", provider: "openai-compat", baseURL: "https://api.openai.com/v1", model: "gpt-4o" },
  { label: "DeepSeek", provider: "openai-compat", baseURL: "https://api.deepseek.com", model: "deepseek-chat" },
  { label: "Kimi", provider: "openai-compat", baseURL: "https://api.moonshot.cn/v1", model: "moonshot-v1-32k" },
  { label: "通义千问", provider: "openai-compat", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-max" },
  { label: "智谱 GLM", provider: "openai-compat", baseURL: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-plus" },
  { label: "Ollama 本地", provider: "openai-compat", baseURL: "http://localhost:11434/v1", model: "qwen2.5" },
];

const STORE_FILE = "settings.json";

export async function loadSettings(): Promise<Settings> {
  const store = await load(STORE_FILE, { autoSave: false, defaults: {} });
  return {
    provider: (await store.get<ProviderKind>("provider")) ?? "anthropic",
    model: (await store.get<string>("model")) ?? "claude-sonnet-4-6",
    baseURL: (await store.get<string>("baseURL")) ?? "",
    ocrModel: (await store.get<string>("ocrModel")) ?? "",
  };
}

export async function saveSettings(s: Settings): Promise<void> {
  const store = await load(STORE_FILE, { autoSave: false, defaults: {} });
  await store.set("provider", s.provider);
  await store.set("model", s.model);
  await store.set("baseURL", s.baseURL);
  await store.set("ocrModel", s.ocrModel);
  await store.save();
}

// P1.1 敏感凭据经系统钥匙串存取（零信任前端）：前端只调命令、只知"是否已配置"，永不接收明文。
// 条目名与 Rust 端 read_secret / start_job 的约定严格一致，仅 "apiKey" | "sessdata"。
export type SecretName = "apiKey" | "sessdata";

// 写入敏感凭据；后端对空串按删除处理，故调用方应仅在值非空时调用（清除走 deleteSecret）。
// invoke 默认返回 Promise<unknown>，显式 <void> 泛型避免 vue-tsc 报类型不匹配。
export function setSecret(name: SecretName, value: string): Promise<void> {
  return invoke<void>("set_secret", { name, value });
}

// 仅查询"是否已配置"，绝不回传明文；IPC 异常时保守视为未配置，
// 真正的密钥库故障会在用户重新保存（setSecret）时以明确错误暴露。
export function hasSecret(name: SecretName): Promise<boolean> {
  return invoke<boolean>("has_secret", { name }).catch(() => false);
}

export function deleteSecret(name: SecretName): Promise<void> {
  return invoke<void>("delete_secret", { name });
}

// P1.2 打开 OS 日志目录（系统文件管理器）。路径解析与打开均在 Rust 侧 command 完成，前端仅触发。
export function openLogDir(): Promise<void> {
  return invoke<void>("open_log_dir");
}
