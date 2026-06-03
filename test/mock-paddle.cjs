#!/usr/bin/env node
// PaddleOCR-json 假进程：仅用于在无真实 paddle 的 mac 上验证 src/ocr/paddle.ts 的状态机。
// 模拟真实引擎的 stdin/stdout 协议：启动吐初始化脏日志 + "OCR init completed." 就绪标志，
// 之后按 stdin 请求里 image_path 的关键字触发不同响应场景。启动期异常由环境变量控制。
const readline = require("node:readline");

function reply(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

// 启动期初始化脏日志（paddle.ts 必须忽略这些直到就绪标志）
process.stdout.write("[mock] loading models...\n");
process.stdout.write("[mock] config parsed\n");

if (process.env.BN_MOCK_EXIT_ON_START === "1") {
  // 就绪前退出：模拟环境不兼容 / 缺依赖
  process.stdout.write("[mock] fatal: missing dependency\n");
  process.exit(1);
}

if (process.env.BN_MOCK_NO_READY === "1") {
  // 永不就绪：持续吐脏日志但绝不打印就绪标志，触发 paddle.ts 的启动超时
  setInterval(() => process.stdout.write("[mock] still warming up...\n"), 100);
} else {
  process.stdout.write("OCR init completed.\n"); // 就绪标志
  serve();
}

function serve() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return; // 非法请求忽略
    }
    const p = String(req.image_path || "");
    if (p.includes("timeout")) return; // 不响应，触发识别超时
    if (p.includes("crash")) process.exit(1); // 运行期崩溃
    if (p.includes("empty")) return reply({ code: 101, data: "No text found" });
    if (p.includes("error")) return reply({ code: 200, data: "读图失败" });
    if (p.includes("garbage")) {
      process.stdout.write("!!! not a json line !!!\n"); // 就绪后混入的脏行，应被忽略
      return reply({ code: 100, data: [{ text: `ocr:${p}`, score: 0.97, box: [[0, 0], [1, 0], [1, 1], [0, 1]] }] });
    }
    // 默认正常：text 回显 image_path，便于验证串行场景下结果不串话
    reply({ code: 100, data: [{ text: `ocr:${p}`, score: 0.99, box: [[0, 0], [1, 0], [1, 1], [0, 1]] }] });
  });
}
