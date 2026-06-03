import type { LLMProvider, CompleteOptions, LLMConfig, LLMMessage } from "./provider.ts";
import { sseData, safeErrorText } from "./sse.ts";

const ANTHROPIC_VERSION = "2023-06-01";

// 把中性 messages 转成 Anthropic content 格式：图片用 source.base64，文本用 text block。
function toAnthropicMessages(messages: LLMMessage[]) {
  return messages.map((m) => {
    if (typeof m.content === "string") return { role: m.role, content: m.content };
    const content = m.content.map((p) =>
      p.type === "text"
        ? { type: "text", text: p.text }
        : { type: "image", source: { type: "base64", media_type: p.mimeType, data: p.dataBase64 } },
    );
    return { role: m.role, content };
  });
}

// Claude 原生 messages API（自有格式，不走 OpenAI 兼容）。
export function createAnthropicProvider(cfg: LLMConfig): LLMProvider {
  const baseURL = (cfg.baseURL ?? "https://api.anthropic.com").replace(/\/+$/, "");
  return {
    name: `anthropic:${cfg.model}`,
    async complete({ system, messages, maxTokens, onDelta, timeoutMs }: CompleteOptions): Promise<string> {
      // 可选总超时：写作不传（维持长流式无限时）；云 OCR 批量串行传值，防服务端假死拖死整集。
      // AbortController + setTimeout 兼容 Node 16（无 AbortSignal.timeout）。
      const controller = new AbortController();
      const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
      try {
        const res = await fetch(`${baseURL}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": cfg.apiKey,
            "anthropic-version": ANTHROPIC_VERSION,
          },
          body: JSON.stringify({
            model: cfg.model,
            max_tokens: maxTokens ?? 16000,
            system,
            messages: toAnthropicMessages(messages),
            stream: true,
          }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Anthropic API ${res.status}: ${await safeErrorText(res)}`);
        }
        let full = "";
        for await (const data of sseData(res.body)) {
          if (!data) continue;
          try {
            const ev = JSON.parse(data) as {
              type?: string;
              delta?: { type?: string; text?: string };
            };
            if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
              full += ev.delta.text;
              onDelta?.(ev.delta.text);
            }
          } catch {
            // 忽略无法解析的行
          }
        }
        return full;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
