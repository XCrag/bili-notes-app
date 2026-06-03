import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

// 统一的带超时/重试 HTTP 工具。B 站各 API/下载原本是裸 fetch 无超时，
// CDN 假死会让请求无限挂起、拖死 orchestrator 的串行循环（整个任务卡在某一步）。
// 与 ocr/cloud.ts 的重试判定同源（瞬时错误重试、4xx/超时不重试）。

export interface FetchJsonOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface DownloadOptions {
  url: string;
  outPath: string;
  headers?: Record<string, string>;
  /** 停滞超时：连接或传输任一阶段超过此时长无数据进展即判定卡死并中断 */
  stallMs?: number;
  maxRetries?: number;
}

// 是否值得重试：仅瞬时故障。鉴权/请求错(4xx)重试无意义；总超时(AbortError)不重试以免叠加长挂。
// 状态码从 Error.message 内嵌的 HTTP 码识别（与 cloud.ts isRetryableOcrError 一致）。
function isRetryableError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false;
  const msg = err instanceof Error ? err.message : String(err);
  const status = msg.match(/(?:API|HTTP).*?(\d{3})/i)?.[1];
  if (status) {
    const code = Number(status);
    if (code === 429 || code >= 500) return true;
    if (code >= 400) return false;
  }
  // 无状态码（fetch failed 这类底层网络抖动）默认放行重试
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A 类：JSON API 短请求。AbortController 总超时 + 瞬时错误退避重试。
// 业务层校验（如 code !== 0）由调用方拿到结果后自行处理，不在此重试。
export async function fetchJson<T = unknown>(url: string, opts: FetchJsonOptions = {}): Promise<T> {
  const { headers, timeoutMs = 10_000, maxRetries = 3 } = opts;
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableError(err)) throw err;
      await delay(Math.min(2 ** attempt * 1000, 5_000));
    } finally {
      clearTimeout(timer);
    }
  }
}

// B 类：大文件流式下载。不用固定总超时（大文件正常下载也很久），改用 stall-timeout 只惩罚"卡住不动"：
// 连接/传输任一阶段超 stallMs 无数据进展即中断。失败有限重试（createWriteStream 默认 'w' flag，重下自动覆盖半成品）。
// 用闭包标志 stalled 判定中断原因，而非解析 err.message——AbortController.abort(reason) 的 reason
// 传播因 node/undici 版本而异，标志位更可靠。
export async function downloadWithStallTimeout(opts: DownloadOptions): Promise<void> {
  const { url, outPath, headers, stallMs = 30_000, maxRetries = 3 } = opts;
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout>;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        controller.abort();
      }, stallMs);
    };
    try {
      armStall(); // 连接阶段也纳入停滞监控
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`视频下载失败 HTTP ${res.status}`);
      armStall(); // 收到响应头，重新计时
      // 无侵入式监控传输进展：每个 chunk 流经时重置停滞计时器（Transform 比监听 'data' 更不易破坏背压）。
      const monitor = new Transform({
        transform(chunk, _enc, cb) {
          armStall();
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as any), monitor, createWriteStream(outPath), {
        signal: controller.signal,
      });
      return;
    } catch (err) {
      const retryable = stalled || isRetryableError(err);
      if (attempt >= maxRetries || !retryable) {
        if (stalled) throw new Error(`视频下载停滞超时（>${stallMs}ms 无数据），已重试 ${attempt} 次`);
        throw err;
      }
      await delay(Math.min(2 ** attempt * 1000, 10_000));
    } finally {
      clearTimeout(stallTimer!);
    }
  }
}
