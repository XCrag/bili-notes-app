import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { existsSync } from "node:fs";
import { resolve as resolvePath, dirname } from "node:path";
import type { OcrBackend, OcrLine } from "./index.ts";

// PaddleOCR-json（hiroi-sora/PaddleOCR-json）本地 OCR 后端：常驻子进程，stdin 写一行
// JSON 请求、stdout 读一行 JSON 响应，严格一问一答。Win/Linux 在无 Apple Vision 时的本地兜底。
//
// 三个最易错点的处理（详见各处注释）：
// 1) 就绪检测同时竞速 line(就绪标志)/exit/error/超时，任一异常立即失败，绝不死等；
// 2) 请求串行化（promise 链互斥），杜绝并发导致 stdin/stdout 串话、结果错位；
// 3) 单图超时只能 kill+重启——协议状态已错位，原地续用会拿到错位的旧响应。

// PaddleOCR-json v1.4.x 就绪后会打印此行；之前的 stdout 全是初始化脏日志需忽略。
// 注意：该文案随版本可能微调，目标机首次联调时以实际输出校准。
const READY_MARKER = "OCR init completed.";
const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_RECOGNIZE_TIMEOUT_MS = 30_000;
// close 优雅退出宽限：发 EOF 后等这么久仍存活则 SIGKILL。
const CLOSE_GRACE_MS = 1_500;

// PaddleOCR-json 单行响应：code 100 成功(data 为结果数组) / 101 无文字(data 为字符串) / 其余为错误码。
interface PaddleResponse {
  code: number;
  data: Array<{ text: string; score: number; box: unknown }> | string;
}

interface PaddleOptions {
  bin: string;
  /** 模型库目录，缺省则用可执行文件内置默认；对应 PaddleOCR-json 的 --models_path。 */
  modelsDir?: string;
  /** 启动就绪超时（ms），默认 20s；测试可调小以快速覆盖超时路径。 */
  startTimeoutMs?: number;
  /** 单图识别超时（ms），默认 30s；超时即 kill 重启。 */
  recognizeTimeoutMs?: number;
}

export function createPaddleBackend({
  bin,
  modelsDir,
  startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  recognizeTimeoutMs = DEFAULT_RECOGNIZE_TIMEOUT_MS,
}: PaddleOptions): OcrBackend {
  const binPath = resolvePath(bin);
  let child: ChildProcess | null = null;
  let rl: Interface | null = null;
  // closed 为不可逆终态：close() 后拒绝一切后续请求，且不被崩溃路径的 dead 覆盖。
  let state: "idle" | "starting" | "ready" | "dead" | "closed" = "idle";
  // 当前在途请求的回调；串行队列保证同一时刻至多一个。进程崩溃/超时时据此立即失败该请求。
  let pending: { resolve: (res: PaddleResponse) => void; reject: (err: Error) => void } | null = null;
  // 串行互斥链：所有 recognize 排成一条 promise 链，确保 stdin/stdout 严格一问一答。
  let tail: Promise<unknown> = Promise.resolve();

  // SIGKILL 指定进程（仅存活时）。kill 偶发同步抛错（进程已不存在）吞掉。
  function killProc(p: ChildProcess | null): void {
    if (p && p.exitCode === null && !p.killed) {
      try {
        p.kill("SIGKILL");
      } catch {
        // 进程已不存在，忽略
      }
    }
  }
  // 主进程退出兜底：常驻子进程不随父进程自动退出，注册同步 kill 防遗留孤儿。close() 成功后移除。
  const killChildSync = (): void => killProc(child);
  process.on("exit", killChildSync);

  // 废弃当前进程并切状态：关 readline、解绑监听、强杀、失败在途请求。幂等，可重复调用。
  // nextState 默认 dead（崩溃/超时后允许下次 recognize 重启）；close() 传 closed。
  function teardown(reason: Error, nextState: "dead" | "closed" = "dead"): void {
    if (rl) {
      rl.close();
      rl = null;
    }
    if (child) {
      const proc = child;
      child = null;
      // 解绑我们的 exit/error 逻辑（防被 kill 后迟到的 exit 触发重复 teardown），但补挂一个 noop
      // error 兜底：ChildProcess 的 error 事件若无任何监听会令 Node 主进程崩溃。
      proc.removeAllListeners();
      proc.once("error", () => {});
      killProc(proc);
    }
    // closed 是终态，不被后续 dead 覆盖（close 的 await 窗口内持久 exit 监听可能以 dead 调入）。
    state = state === "closed" ? "closed" : nextState;
    if (pending) {
      pending.reject(reason);
      pending = null;
    }
  }

  // 懒启动并等待就绪。line(就绪标志)/exit/error/超时 四方竞速，任一异常立即 reject，绝不死等。
  function ensureStarted(): Promise<void> {
    if (state === "closed") return Promise.reject(new Error("PaddleOCR-json 实例已关闭"));
    if (state === "ready" && child && child.exitCode === null) return Promise.resolve();
    state = "starting";
    return new Promise<void>((resolve, reject) => {
      const args = ["--use_debug=0"];
      if (modelsDir) args.push(`--models_path=${resolvePath(modelsDir)}`);

      let proc: ChildProcess;
      try {
        // cwd 必须为可执行文件所在目录：PaddleOCR-json 依赖同目录的 models/动态库相对定位。
        proc = spawn(binPath, args, { cwd: dirname(binPath) });
      } catch (err) {
        state = "dead";
        return reject(asError(err, "PaddleOCR-json 启动失败"));
      }
      child = proc;

      if (!proc.stdout || !proc.stdin) {
        const e = new Error("无法建立 PaddleOCR-json 标准输入输出管道");
        teardown(e);
        return reject(e);
      }

      // 排空 stderr 防 pipe buffer 写满反压致假死（与 Rust 端消费内核 stderr 同源的坑）。
      proc.stderr?.resume();
      // stdin/stdout 是独立底层 socket：进程崩溃瞬间的 write/read 会在其上抛 EPIPE/error，
      // 无监听会令 Node 主进程崩溃（经典子进程 IPC 坑）。挂 noop 兜底，真正的失败交由 exit/超时处理。
      proc.stdin.on("error", () => {});
      proc.stdout.on("error", () => {});

      const timer = setTimeout(() => {
        const e = new Error(`PaddleOCR-json 启动超时（${startTimeoutMs / 1000}s），疑似环境不兼容或缺少依赖`);
        teardown(e);
        reject(e);
      }, startTimeoutMs);

      // 持久 exit 监听（不在就绪后解绑）：启动期退出=启动失败；运行期退出=进程崩溃，
      // 立即失败在途请求并置 dead，免去干等单图超时。
      proc.on("exit", (code) => {
        clearTimeout(timer);
        const wasStarting = state === "starting";
        teardown(new Error(`PaddleOCR-json 进程退出（code=${code ?? "null"}）`));
        if (wasStarting) {
          reject(new Error(`PaddleOCR-json 启动即退出（code=${code ?? "null"}），疑似环境不兼容或缺少依赖`));
        }
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        const e = asError(err, "PaddleOCR-json 进程错误");
        teardown(e);
        reject(e);
      });

      rl = createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        if (state === "starting") {
          if (line.includes(READY_MARKER)) {
            clearTimeout(timer);
            state = "ready";
            resolve();
          }
          return; // 就绪前的脏日志一律忽略
        }
        if (state === "ready" && pending) {
          const res = tryParse(line);
          // 就绪后 stdout 理论上仅输出结果 JSON；偶发非 JSON 行（混入告警等）忽略、靠超时兜底，
          // 不直接失败当前请求——一行脏数据误杀整帧的代价高于多等一会儿。
          if (res) {
            const settle = pending;
            pending = null;
            settle.resolve(res);
          }
        }
      });
    });
  }

  // 单图识别一次（已在串行队列内）：启动→写请求→等响应/超时。
  async function recognizeOnce(imagePath: string): Promise<OcrLine[]> {
    if (state === "closed") throw new Error("PaddleOCR-json 实例已关闭");
    await ensureStarted();
    if (!child || !child.stdin || child.exitCode !== null) {
      throw new Error("PaddleOCR-json 进程不可用");
    }
    const stdin = child.stdin;
    return new Promise<OcrLine[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 超时：响应可能在未来才到达、协议状态已错位，只能整进程 kill+重启。错误带 imagePath 上下文，
        // 经 teardown 内的 pending.reject 抛出（不再单独 reject，否则重复 settle 会丢弃这份上下文）。
        teardown(new Error(`PaddleOCR-json 识别超时（${recognizeTimeoutMs / 1000}s）：${imagePath}`));
      }, recognizeTimeoutMs);

      pending = {
        resolve: (res) => {
          clearTimeout(timer);
          try {
            resolve(mapResponse(res));
          } catch (err) {
            reject(asError(err, "PaddleOCR-json 识别失败"));
          }
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };

      try {
        // 必须 JSON.stringify：Windows 路径反斜杠手拼会破坏 JSON。绝对路径避免受子进程 cwd 影响。
        stdin.write(JSON.stringify({ image_path: resolvePath(imagePath) }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        pending = null;
        const e = asError(err, "向 PaddleOCR-json 写入失败");
        teardown(e);
        reject(e);
      }
    });
  }

  return {
    name: "paddle",
    async available() {
      return existsSync(binPath);
    },
    recognize(imagePath: string): Promise<OcrLine[]> {
      // 串到队尾；前一请求无论成败都不阻断后续（.catch 吞掉以免链断裂）。
      const result = tail.then(() => recognizeOnce(imagePath));
      tail = result.catch(() => {});
      return result;
    },
    async close() {
      if (state === "closed") return;
      // 开头即置终态：拦截 tail 链上已排队但尚未执行的请求（recognizeOnce/ensureStarted 顶部据此抛错），
      // 防它们在本次关闭后又触发重启进程，导致 close 形同虚设。
      state = "closed";
      process.off("exit", killChildSync);
      const proc = child;
      if (proc && proc.exitCode === null) {
        proc.stdin?.end(); // 关 stdin 发 EOF 请求优雅退出
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, CLOSE_GRACE_MS);
          proc.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      teardown(new Error("PaddleOCR-json 已关闭"), "closed"); // 宽限后仍存活则在此 SIGKILL 兜底
    },
  };
}

// 解析 JSON 行；非 JSON 或缺 code 字段返回 null（交由调用方决定忽略或兜底）。
function tryParse(line: string): PaddleResponse | null {
  try {
    const v = JSON.parse(line) as PaddleResponse;
    return typeof v?.code === "number" ? v : null;
  } catch {
    return null;
  }
}

// 响应 → OcrLine[]。code 100 取 data 数组；101 无字返回空；其余抛带错误码的异常。
// bbox 占位 [0,0,1,1]：下游 writer 只消费 text，精确坐标 YAGNI（与 cloud 后端一致）。
function mapResponse(res: PaddleResponse): OcrLine[] {
  if (res.code === 101) return [];
  if (res.code === 100 && Array.isArray(res.data)) {
    return res.data.map((item) => ({
      text: item.text,
      confidence: typeof item.score === "number" ? item.score : 1,
      bbox: [0, 0, 1, 1] as [number, number, number, number],
    }));
  }
  const detail = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
  throw new Error(`PaddleOCR-json 错误码 ${res.code}：${detail}`);
}

function asError(err: unknown, prefix: string): Error {
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(`${prefix}：${msg}`);
}
