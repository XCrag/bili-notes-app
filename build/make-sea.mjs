// P1.3 SEA 构建：把 dist/core.cjs 打成自包含单可执行文件 dist/core-<triple>[.exe]，
// 使分发到无 node 环境的机器也能运行内核（替代生产环境的 `node dist/core.cjs`）。
//
// 流程严格依据 Node 官方 SEA 文档（v24 走 --experimental-sea-config + postject 注入，
// 因 --build-sea 需 v25.5+）：生成 blob → 复制 node 二进制 → (mac 移除签名) →
// postject 注入 blob → (mac ad-hoc 重签) → chmod。
// 跨平台 caveat：useCodeCache/useSnapshot 必须 false（见 sea-config.json，默认即 false）。
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { inject } from "postject";

const SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const BLOB = "build/sea-prep.blob";
const CORE = "dist/core.cjs";

// 目标 triple 决定产物名，且必须与 src-tauri/build.rs 注入的 env!("TARGET") 一致，
// 否则 prod 运行期按 core-<triple> 定位 sidecar 会落空。
function detectTriple() {
  const i = process.argv.indexOf("--target");
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  // 本地非交叉编译时 rustc host == cargo TARGET；CI 交叉编译时须用 --target 显式传入。
  const vv = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const m = vv.match(/^host:\s*(.+)$/m);
  if (!m) throw new Error("无法从 `rustc -vV` 解析 host triple，请用 --target <triple> 显式指定");
  return m[1].trim();
}

async function main() {
  if (!existsSync(CORE)) {
    throw new Error(`缺少 ${CORE}，请先运行 bundle:core（node build/bundle-core.mjs）`);
  }

  const triple = detectTriple();
  const isWin = triple.includes("windows");
  const isMac = triple.includes("apple-darwin");

  // SEA 注入的是当前 node（process.arch）二进制，不支持交叉编译：目标架构与当前不符会产出
  // 架构错位、目标机 Exec format error 的二进制，故显式校验拦截（CI 须各平台原生构建）。
  const wantArch = triple.startsWith("aarch64") ? "arm64" : triple.startsWith("x86_64") ? "x64" : null;
  if (wantArch && wantArch !== process.arch) {
    throw new Error(
      `SEA 不支持交叉编译：目标 ${triple}(${wantArch}) 与当前 node 架构(${process.arch}) 不符，请在 ${wantArch} 原生环境构建`,
    );
  }

  const outName = isWin ? `dist/core-${triple}.exe` : `dist/core-${triple}`;
  console.log(`[sea] target = ${triple} → ${outName}`);

  // 1. 生成 SEA 准备 blob
  console.log("[sea] 生成 blob…");
  execFileSync(process.execPath, ["--experimental-sea-config", "build/sea-config.json"], {
    stdio: "inherit",
  });

  // 2. 复制当前 node 二进制作为承载体
  console.log("[sea] 复制 node 二进制…");
  copyFileSync(process.execPath, outName);

  // 3. mac：注入会破坏原 ad-hoc 签名，须先移除（注入后再重签）
  if (isMac) {
    execFileSync("codesign", ["--remove-signature", outName], { stdio: "inherit" });
  }

  // 4. postject 注入 blob（mac 需指定 Mach-O 段名 NODE_SEA）
  console.log("[sea] postject 注入 blob…");
  await inject(outName, "NODE_SEA_BLOB", readFileSync(BLOB), {
    sentinelFuse: SENTINEL_FUSE,
    ...(isMac ? { machoSegmentName: "NODE_SEA" } : {}),
  });

  // 5. mac：重新 ad-hoc 签名，否则 Gatekeeper 拒绝执行
  if (isMac) {
    execFileSync("codesign", ["--sign", "-", outName], { stdio: "inherit" });
  }

  // 6. unix：补执行位
  if (!isWin) chmodSync(outName, 0o755);

  // 7. 清理临时 blob
  rmSync(BLOB, { force: true });

  console.log(`✅ SEA 可执行 → ${outName}`);
}

main().catch((e) => {
  console.error("❌ SEA 构建失败:", e.message);
  process.exit(1);
});
