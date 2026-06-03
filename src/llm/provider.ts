import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAICompatProvider } from "./openai-compat.ts";

export interface TextPart {
  type: "text";
  text: string;
}

// 中性图片表示：由各适配器转成厂商格式（anthropic source.base64 / openai image_url data-uri）。
// 供云 OCR 把帧图喂给多模态 LLM 用。
export interface ImagePart {
  type: "image";
  mimeType: string;
  dataBase64: string;
}

export type ContentPart = TextPart | ImagePart;

export interface LLMMessage {
  role: "user" | "assistant";
  /** 纯文本（写作场景）或多模态块（OCR 传图）。多模态块由 provider 适配器转厂商格式。 */
  content: string | ContentPart[];
}

export interface CompleteOptions {
  system: string;
  messages: LLMMessage[];
  maxTokens?: number;
  onDelta?: (text: string) => void;
  /** 可选总超时(ms)。不传=不限时（写作长流式维持现状）；云 OCR 批量串行传值，防服务端假死拖死整集。 */
  timeoutMs?: number;
}

export interface LLMProvider {
  readonly name: string;
  complete(opts: CompleteOptions): Promise<string>;
}

export type ProviderKind = "anthropic" | "openai-compat";

export interface LLMConfig {
  provider: ProviderKind;
  apiKey: string;
  model: string;
  /** openai-compat 用：到 /v1 为止的 base URL，如 https://api.deepseek.com/v1 */
  baseURL?: string;
}

// 工厂：两个适配器覆盖绝大多数 LLM 服务——openai-compat 配 baseURL 即可接
// OpenAI / DeepSeek / Kimi / 通义 / 智谱 / Ollama / vLLM 等；Claude 用自有 messages 格式单列。
export function createProvider(cfg: LLMConfig): LLMProvider {
  if (cfg.provider === "anthropic") return createAnthropicProvider(cfg);
  return createOpenAICompatProvider(cfg);
}
