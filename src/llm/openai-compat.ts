import type { LLMProvider, CompleteOptions, LLMConfig, LLMMessage } from "./provider.ts";
import { sseData, safeErrorText } from "./sse.ts";

// 把中性 messages 转成 OpenAI 格式：图片用 image_url data-uri，文本用 text part。
function toOpenAIMessages(system: string, messages: LLMMessage[]) {
  const rest = messages.map((m) => {
    if (typeof m.content === "string") return { role: m.role, content: m.content };
    const content = m.content.map((p) =>
      p.type === "text"
        ? { type: "text", text: p.text }
        : { type: "image_url", image_url: { url: `data:${p.mimeType};base64,${p.dataBase64}` } },
    );
    return { role: m.role, content };
  });
  return [{ role: "system", content: system }, ...rest];
}

// OpenAI 兼容 chat/completions：配 baseURL 即可接 OpenAI/DeepSeek/Kimi/通义/智谱/Ollama/vLLM 等。
export function createOpenAICompatProvider(cfg: LLMConfig): LLMProvider {
  const baseURL = (cfg.baseURL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  return {
    name: `openai-compat:${cfg.model}`,
    async complete({ system, messages, maxTokens, onDelta, timeoutMs }: CompleteOptions): Promise<string> {
      // 可选总超时：写作不传（维持长流式无限时）；云 OCR 批量串行传值，防服务端假死/SSE 不关闭
      // 导致 reader.read() 永挂、进而拖死整集。AbortController + setTimeout 兼容 Node 16。
      const controller = new AbortController();
      const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
      try {
        const res = await fetch(`${baseURL}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify({
            model: cfg.model,
            max_tokens: maxTokens ?? 8192,
            stream: true,
            messages: toOpenAIMessages(system, messages),
          }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`OpenAI 兼容 API ${res.status}: ${await safeErrorText(res)}`);
        }
        let full = "";
        for await (const data of sseData(res.body)) {
          if (!data || data === "[DONE]") continue;
          try {
            const ev = JSON.parse(data) as {
              choices?: { delta?: { content?: string } }[];
            };
            const text = ev.choices?.[0]?.delta?.content;
            if (text) {
              full += text;
              onDelta?.(text);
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
