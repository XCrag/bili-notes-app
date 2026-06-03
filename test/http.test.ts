import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fetchJson, downloadWithStallTimeout } from "../src/http.ts";

// http.ts 行为单测：mock 全局 fetch 驱动真实 fetchJson / downloadWithStallTimeout，
// 验证超时、重试次数、4xx 不重试、停滞中断。用小 timeout/stall 值加速。

const realFetch = globalThis.fetch;
let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (e) {
    console.log(`  ❌ ${name}: ${e instanceof Error ? e.message : e}`);
    failed++;
  }
}

// 构造一个 Response-like 假对象
function jsonRes(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as any;
}

// 永远卡住、只吐一个 chunk 就不再有进展的 web ReadableStream（触发 stall）
function stallingBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array([1, 2, 3]));
      // 不 close、不再 enqueue —— 模拟 CDN 假死
    },
  });
}

// 完整吐完即关闭的 web ReadableStream（正常下载）
function fullBody(payload: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(payload);
      c.close();
    },
  });
}

async function main(): Promise<void> {
  console.log("running http.ts tests");

  await test("fetchJson 正常返回", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonRes(200, { code: 0, data: "ok" });
    }) as any;
    const r = await fetchJson<any>("http://x", { maxRetries: 3 });
    assert.equal(r.data, "ok");
    assert.equal(calls, 1, "成功应只调用 1 次");
  });

  await test("fetchJson 5xx 重试后成功（调用 2 次）", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls < 2 ? jsonRes(503, {}) : jsonRes(200, { ok: 1 });
    }) as any;
    const r = await fetchJson<any>("http://x", { maxRetries: 3 });
    assert.equal(r.ok, 1);
    assert.equal(calls, 2, "应重试 1 次后成功");
  });

  await test("fetchJson 4xx 不重试（仅 1 次）", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonRes(404, {});
    }) as any;
    await assert.rejects(() => fetchJson("http://x", { maxRetries: 3 }));
    assert.equal(calls, 1, "4xx 应立即失败不重试");
  });

  await test("fetchJson 超时抛 AbortError 且不重试", async () => {
    let calls = 0;
    globalThis.fetch = ((_url: string, opts: any) => {
      calls++;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    }) as any;
    await assert.rejects(() => fetchJson("http://x", { timeoutMs: 100, maxRetries: 3 }), /aborted/);
    assert.equal(calls, 1, "超时(AbortError)不应重试");
  });

  await test("download 正常完成并落盘", async () => {
    const out = join(tmpdir(), `bn_http_dl_${process.pid}.bin`);
    globalThis.fetch = (async () => ({ ok: true, status: 200, body: fullBody(new Uint8Array([9, 8, 7])) })) as any;
    await downloadWithStallTimeout({ url: "http://x", outPath: out, stallMs: 1000, maxRetries: 1 });
    const buf = await readFile(out);
    assert.deepEqual([...buf], [9, 8, 7]);
    await rm(out, { force: true });
  });

  await test("download 停滞触发中断+重试后抛停滞超时", async () => {
    let calls = 0;
    const out = join(tmpdir(), `bn_http_stall_${process.pid}.bin`);
    globalThis.fetch = (async () => {
      calls++;
      return { ok: true, status: 200, body: stallingBody() };
    }) as any;
    await assert.rejects(
      () => downloadWithStallTimeout({ url: "http://x", outPath: out, stallMs: 150, maxRetries: 1 }),
      /停滞超时/,
    );
    assert.equal(calls, 2, "maxRetries=1 应尝试 2 次（初次+1 重试）");
    await rm(out, { force: true });
  });

  globalThis.fetch = realFetch;
  console.log(`\nhttp.ts: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
