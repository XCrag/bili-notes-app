import { createPaddleBackend } from "../src/ocr/paddle.ts";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

// paddle.ts 状态机集成测试：用 mock-paddle.cjs 假进程驱动真实 createPaddleBackend，
// 在无真实 PaddleOCR-json 的 mac 上覆盖 就绪/正常/无字/错误码/脏行/串行/超时重启/崩溃重启/启动失败 全路径。
// 运行：npx tsx test/paddle.test.ts

const here = dirname(fileURLToPath(import.meta.url));
const MOCK = join(here, "mock-paddle.cjs");

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`❌ ${name}\n   ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}

await test("就绪检测：忽略启动脏日志后正常识别", async () => {
  const b = createPaddleBackend({ bin: MOCK });
  assert.equal(await b.available(), true);
  const lines = await b.recognize("/tmp/normal.jpg");
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.text, "ocr:/tmp/normal.jpg");
  assert.equal(lines[0]!.confidence, 0.99);
  assert.deepEqual(lines[0]!.bbox, [0, 0, 1, 1]);
  await b.close();
});

await test("code 101 无文字 → 空数组", async () => {
  const b = createPaddleBackend({ bin: MOCK });
  assert.deepEqual(await b.recognize("/tmp/empty.jpg"), []);
  await b.close();
});

await test("错误码 200 → 抛错", async () => {
  const b = createPaddleBackend({ bin: MOCK });
  await assert.rejects(() => b.recognize("/tmp/error.jpg"), /错误码 200/);
  await b.close();
});

await test("就绪后脏行被忽略、仍取到正常结果", async () => {
  const b = createPaddleBackend({ bin: MOCK });
  const lines = await b.recognize("/tmp/garbage.jpg");
  assert.equal(lines[0]!.text, "ocr:/tmp/garbage.jpg");
  await b.close();
});

await test("并发请求串行化、结果不串话", async () => {
  const b = createPaddleBackend({ bin: MOCK });
  const paths = ["/tmp/normal_a.jpg", "/tmp/normal_b.jpg", "/tmp/normal_c.jpg"];
  const results = await Promise.all(paths.map((p) => b.recognize(p)));
  results.forEach((r, i) => assert.equal(r[0]!.text, `ocr:${paths[i]}`));
  await b.close();
});

await test("识别超时 → kill 进程并在下次自动重启恢复", async () => {
  const b = createPaddleBackend({ bin: MOCK, recognizeTimeoutMs: 400 });
  await assert.rejects(() => b.recognize("/tmp/timeout.jpg"), /识别超时/);
  const lines = await b.recognize("/tmp/normal.jpg"); // 进程已被 kill，应重启新进程
  assert.equal(lines[0]!.text, "ocr:/tmp/normal.jpg");
  await b.close();
});

await test("运行期崩溃 → 立即失败（不等满超时）且可重启", async () => {
  const b = createPaddleBackend({ bin: MOCK, recognizeTimeoutMs: 5000 });
  const t0 = Date.now();
  await assert.rejects(() => b.recognize("/tmp/crash.jpg"));
  assert.ok(Date.now() - t0 < 3000, "崩溃应由持久 exit 监听立即失败，不应干等超时");
  const lines = await b.recognize("/tmp/normal.jpg");
  assert.equal(lines[0]!.text, "ocr:/tmp/normal.jpg");
  await b.close();
});

await test("启动即退出 → 报环境不兼容类错误", async () => {
  process.env.BN_MOCK_EXIT_ON_START = "1";
  const b = createPaddleBackend({ bin: MOCK });
  await assert.rejects(() => b.recognize("/tmp/normal.jpg"), /启动即退出|不可用/);
  delete process.env.BN_MOCK_EXIT_ON_START;
  await b.close();
});

await test("永不就绪 → 触发启动超时", async () => {
  process.env.BN_MOCK_NO_READY = "1";
  const b = createPaddleBackend({ bin: MOCK, startTimeoutMs: 400 });
  await assert.rejects(() => b.recognize("/tmp/normal.jpg"), /启动超时|不可用/);
  delete process.env.BN_MOCK_NO_READY;
  await b.close();
});

await test("bin 不存在 → available()=false", async () => {
  const b = createPaddleBackend({ bin: "/nonexistent/paddle-json" });
  assert.equal(await b.available(), false);
  await b.close();
});

await test("close 后再 recognize → 抛已关闭（终态拦截）", async () => {
  const b = createPaddleBackend({ bin: MOCK });
  await b.recognize("/tmp/normal.jpg");
  await b.close();
  await assert.rejects(() => b.recognize("/tmp/normal.jpg"), /已关闭/);
});

console.log(`\n${passed} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
