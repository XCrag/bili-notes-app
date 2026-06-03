import { readFile } from "node:fs/promises";
import { createProvider, type LLMConfig } from "../llm/provider.ts";
import type { OcrBackend, OcrLine } from "./index.ts";

// 强硬纯 OCR 指令：多模态 LLM 天然倾向"描述图片/加前言/总结"，需明令只逐行转录、不解释、不臆造。
// 与 writer 的"绝不臆造 OCR 里不存在的事实"原则一致。
export const OCR_SYSTEM_PROMPT = `你是一个纯文本 OCR 引擎。你的唯一任务是逐字提取图片中出现的所有文字。
规则：
1. 只输出图中真实存在的文字，绝不添加任何解释、前言或总结（禁止出现"图中文字如下""以下是"等任何描述性语句）。
2. 按从上到下、从左到右的阅读顺序输出，不同文本块之间用换行分隔。
3. 保留原文，不翻译、不改写、不补全；识别不确定的内容宁可略过，也绝不臆造。
4. 若图中没有任何文字，直接输出空内容，不要做任何说明。`;

// 单帧云 OCR 总超时：多模态识别通常数秒到十几秒，60s 给足余量；超时即判该帧失败，
// 防服务端假死/SSE 不关闭导致 orchestrator 串行循环永久挂起（写作场景不设超时，故仅在此显式传入）。
const CLOUD_OCR_TIMEOUT_MS = 60_000;
// 瞬时错误（限流/5xx/网络抖动）的最大退避重试次数；超时与鉴权类错误不在此列（见 isRetryableOcrError）。
const MAX_RETRIES = 2;

function detectMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

// 剥离整体被 markdown 代码块包裹的输出（```lang\n…\n```）。部分模型无视纯 OCR 指令仍会套 fence，
// 不剥离会把 ``` 行当成正文。保守起见只处理"整体包裹"，绝不删"以下是/图中文字"等前缀——
// 那些字可能真出现在画面里，误删等于臆改 OCR 结果。
function stripCodeFence(text: string): string {
  const m = text.match(/^\s*```(?:\w+)?\n([\s\S]*?)\n```\s*$/);
  return m?.[1] ?? text;
}

// 多模态 LLM 返回的纯文本按行切成 OcrLine。
// bbox/confidence：多模态 LLM 给不出精确坐标与逐行置信度，填占位值——
// 这意味着云 OCR 产物无法参与"按位置过滤弹幕/水印"的空间过滤增值（该能力依赖 vision/paddle 的真实 bbox）。
function textToOcrLines(text: string): OcrLine[] {
  return stripCodeFence(text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => ({
      text: line,
      bbox: [0, 0, 1, 1] as [number, number, number, number],
      confidence: 1,
    }));
}

// 是否值得重试：仅瞬时故障重试。鉴权/请求错（4xx）重试无意义；超时（AbortError）不重试——
// 否则会叠加多次长挂。错误类型从 provider 抛出的 Error.message 内嵌的 HTTP 状态码识别。
function isRetryableOcrError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false;
  const msg = err instanceof Error ? err.message : String(err);
  // provider 错误形如 "…API <status>: …"，用非贪婪匹配取 API/HTTP 之后首个 3 位数字作状态码
  // （比 \D* 更耐前缀含数字的格式变动）。
  const status = msg.match(/(?:API|HTTP).*?(\d{3})/i)?.[1];
  if (status) {
    const code = Number(status);
    if (code === 429 || code >= 500) return true;
    if (code >= 400) return false;
  }
  // 无状态码（如 fetch failed 这类底层网络抖动）默认放行重试
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 云 OCR 后端：把帧图喂给多模态 LLM 做识别，复用写作的 LLMProvider 抽象（纯 fetch，无 SDK）。
// 跨平台纯 HTTP，是 mac 之外平台在本地 OCR（P3.4 paddle）落地前的可用兜底，也可作为云增强。
export function createCloudOcrBackend({ llm }: { llm: LLMConfig }): OcrBackend {
  // provider 在闭包内建一次、整集复用，避免逐帧重建。
  const provider = createProvider(llm);
  return {
    name: `cloud:${llm.model}`,
    async available() {
      return Boolean(llm.apiKey && llm.model);
    },
    async recognize(imagePath: string): Promise<OcrLine[]> {
      const dataBase64 = (await readFile(imagePath)).toString("base64");
      const mimeType = detectMime(imagePath);
      for (let attempt = 0; ; attempt++) {
        try {
          const text = await provider.complete({
            system: OCR_SYSTEM_PROMPT,
            messages: [
              {
                role: "user",
                content: [
                  { type: "image", mimeType, dataBase64 },
                  { type: "text", text: "转录这张图中的所有文字。" },
                ],
              },
            ],
            maxTokens: 4096,
            timeoutMs: CLOUD_OCR_TIMEOUT_MS,
          });
          return textToOcrLines(text);
        } catch (err) {
          if (attempt >= MAX_RETRIES || !isRetryableOcrError(err)) throw err;
          // 指数退避（1s、2s）缓解瞬时限流/网络抖动，再行重试
          await delay(2 ** attempt * 1000);
        }
      }
    },
  };
}
