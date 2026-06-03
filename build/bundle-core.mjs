import { build } from "esbuild";

// 把 TS 内核（job-runner + orchestrator + 所有依赖）打包成单文件 CJS，
// 供 Tauri Rust 端 spawn `node dist/core.cjs` 调用。
// node 内置模块自动 external；@anthropic-ai/sdk 等打进 bundle。

await build({
  entryPoints: ["bin/job-runner.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  outfile: "dist/core.cjs",
  banner: { js: "// 由 build/bundle-core.mjs 生成，请勿手改" },
});

console.log("✅ bundled → dist/core.cjs");
