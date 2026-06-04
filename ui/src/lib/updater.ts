import { reactive } from "vue";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

// 更新流程状态：idle 初始 / checking 检查中 / available 有新版 / downloading 下载安装中 /
// ready 已就绪待重启 / latest 已是最新 / error 出错。
type UpdaterStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "latest"
  | "error";

interface UpdaterState {
  status: UpdaterStatus;
  version: string;
  body: string;
  progress: number;
  errorMsg: string;
}

// 模块级单例状态：App 启动静默检查与设置页「检查更新」入口共享同一份状态，
// 使启动时检测到的新版能在用户打开设置页时直接进入「下载并安装」，无需二次检查。
const state = reactive<UpdaterState>({
  status: "idle",
  version: "",
  body: "",
  progress: 0,
  errorMsg: "",
});

// check() 返回的 Update 句柄带有 downloadAndInstall 等方法，刻意置于 reactive 之外，
// 避免被 Vue 响应式代理包裹后破坏方法的内部绑定。
let pendingUpdate: Update | null = null;

// 检查并发锁：silent 检查不改 state.status（保持原状不打扰），无法仅靠 status 判定"正在检查"，
// 否则"启动静默检查"与"用户手动检查"会并发触发两次 check()。用独立标志兜住二者。
let isChecking = false;

// 检查更新。silent=true 供启动静默检查：无更新或出错都不改变可见状态、不打扰用户，
// 仅在确有新版时切到 available；silent=false 供用户手动点击：完整呈现 checking/latest/error。
async function runCheck(silent = false): Promise<void> {
  // 正在检查、下载中、或更新已就绪（待重启）时不再发起，避免并发与覆盖既有终态。
  if (isChecking || state.status === "downloading" || state.status === "ready") return;
  isChecking = true;
  if (!silent) {
    state.status = "checking";
    state.errorMsg = "";
  }
  try {
    const update = await check();
    if (update) {
      pendingUpdate = update;
      state.version = update.version;
      state.body = update.body ?? "";
      state.status = "available";
    } else if (!silent) {
      state.status = "latest";
    }
  } catch (err) {
    if (silent) {
      // 启动静默检查失败（多为离线/网络波动，或 IPC 尚未就绪）不应打扰用户，仅留痕日志，保持原状态。
      console.warn("[updater] 启动静默检查失败（已忽略）:", err);
    } else {
      state.status = "error";
      state.errorMsg = `检查更新失败：${err}`;
    }
  } finally {
    isChecking = false;
  }
}

// 下载并安装已检测到的更新；进度按累计下载字节 / 总字节换算为 0~100，
// 总长度缺失时进度停留 0、仅在 Finished 跳到 100，避免显示误导性数字。
async function runInstall(): Promise<void> {
  if (!pendingUpdate) return;
  state.status = "downloading";
  state.progress = 0;
  state.errorMsg = "";
  let total = 0;
  let downloaded = 0;
  try {
    await pendingUpdate.downloadAndInstall((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength ?? 0;
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        if (total > 0) {
          state.progress = Math.min(100, Math.round((downloaded / total) * 100));
        }
      } else if (event.event === "Finished") {
        state.progress = 100;
      }
    });
    state.status = "ready";
  } catch (err) {
    // 安装失败丢弃句柄：Rust 侧的 Update 可能已失效，迫使下次必经 check() 重新获取，避免复用脏句柄。
    pendingUpdate = null;
    state.status = "error";
    state.errorMsg = `下载更新失败：${err}`;
  }
}

// 安装完成后重启使新版本生效。
// 注意（留 Windows 实机验收）：Windows 上 install 阶段安装器需替换正在运行的 exe，应用会被自动退出，
// 届时可能根本到不了「ready → 用户点重启」这一步；mac/Linux 走「就绪后用户手动点重启」的通用流程。
// 保持官方示例的通用 relaunch（框架自身处理平台差异），平台特化行为留实机/CI 验收，不在 mac 开发机臆测分支。
async function runRelaunch(): Promise<void> {
  try {
    await relaunch();
  } catch (err) {
    state.status = "error";
    state.errorMsg = `重启失败，请手动重启应用：${err}`;
  }
}

// 暴露共享状态与操作；状态为模块级单例，多处调用 useUpdater 复用同一份。
export function useUpdater() {
  return { state, check: runCheck, install: runInstall, relaunchApp: runRelaunch };
}
