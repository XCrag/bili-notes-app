use serde::Deserialize;
use std::process::Stdio;
use tauri::ipc::Channel;
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tauri_plugin_log::{Target, TargetKind};
use tauri_plugin_opener::OpenerExt;

mod binaries;
mod secrets;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobArgs {
    bvid: String,
    out: String,
    episodes: Option<String>,
    quality: Option<String>,
    provider: Option<String>,
    // 前端 tauri.ts 发的字段名是 baseURL（大写 URL，与 LLMConfig 对齐）；
    // rename_all=camelCase 默认会把 base_url 映射为 baseUrl，与前端不匹配会丢值，
    // 导致 openai-compat 回落到默认 openai.com 端点而超时，故显式 rename 对齐 IPC 契约。
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    model: Option<String>,
    // 云 OCR 视觉模型名（复用写作 provider/key/baseURL，仅模型不同）。
    // 纯小写无缩写，camelCase 映射为 ocrModel，与前端一致，无需像 baseURL 那样显式 rename。
    ocr_model: Option<String>,
}

// 调内核 core.cjs，把它 stdout 的每行 JSON 原样转发给前端 Channel。
// 开发期路径用 CARGO_MANIFEST_DIR 推算（src-tauri 的同级 ../dist、../bin-native）；
// 分发期（P4）改为 Tauri resource / sidecar。
#[tauri::command]
async fn start_job(
    app: tauri::AppHandle,
    args: JobArgs,
    on_event: Channel<serde_json::Value>,
) -> Result<(), String> {
    // 首次运行先确保跨平台二进制就绪（mac 为空操作，仍走内置 swift+vision）；
    // 下载进度复用同一 on_event Channel 透传，UI 在 job 起始阶段展示「准备依赖」。
    let app_data = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("获取应用数据目录失败: {e}"))?;
    let bin_dir = app_data.join("bin");
    let bins = binaries::ensure_binaries(&bin_dir, &on_event).await?;

    // 开发期：走系统 node 跑源码树的 dist/core.cjs（零打包损耗，cwd=源码根、产物落 ./out）。
    // 生产期：走打进 resources 的自包含 SEA 可执行 core-<triple>（无 node 依赖），
    // cwd 设为可写的 app 数据目录（app bundle 目录通常只读），产物落用户数据目录下 ./out。
    let native_dir: String;
    let mut cmd = if cfg!(debug_assertions) {
        let project_root = format!("{}/..", env!("CARGO_MANIFEST_DIR"));
        let core = format!("{project_root}/dist/core.cjs");
        native_dir = format!("{project_root}/bin-native");
        let mut c = Command::new("node");
        c.current_dir(&project_root);
        c.arg(&core);
        c
    } else {
        let res = app
            .path()
            .resource_dir()
            .map_err(|e| format!("获取资源目录失败: {e}"))?;
        let triple = env!("TARGET");
        let core_name = if cfg!(target_os = "windows") {
            format!("core-{triple}.exe")
        } else {
            format!("core-{triple}")
        };
        let core_path = res.join(&core_name);
        let bn = res.join("bin-native");
        // resources 拷贝可能丢失执行位，prod 启动前对 SEA 可执行与 swift sidecar 兜底补 +x（仅 unix）。
        #[cfg(unix)]
        {
            let _ = binaries::set_executable(&core_path);
            let _ = binaries::set_executable(&bn.join("extract_frame"));
            let _ = binaries::set_executable(&bn.join("ocr_json"));
        }
        native_dir = bn.to_string_lossy().into_owned();
        // app 数据目录首次启动可能尚不存在，current_dir 指向不存在目录会导致 spawn 失败，故先确保创建。
        std::fs::create_dir_all(&app_data).map_err(|e| format!("创建应用数据目录失败: {e}"))?;
        let mut c = Command::new(&core_path);
        c.current_dir(&app_data);
        c
    };
    cmd.arg(&args.bvid).arg(&args.out);
    if let Some(v) = &args.episodes {
        cmd.arg("--episodes").arg(v);
    }
    if let Some(v) = &args.quality {
        cmd.arg("--quality").arg(v);
    }
    if let Some(v) = &args.provider {
        cmd.arg("--provider").arg(v);
    }
    if let Some(v) = &args.base_url {
        cmd.arg("--base-url").arg(v);
    }
    if let Some(v) = &args.model {
        cmd.arg("--model").arg(v);
    }
    if let Some(v) = &args.ocr_model {
        cmd.arg("--ocr-model").arg(v);
    }
    cmd.env("BN_NATIVE_DIR", &native_dir);
    // 敏感凭据（P1.1）改从系统钥匙串读取，不再经前端 JobArgs 传递：杜绝明文在前端 JS 内存流转或落盘。
    // 仍走 env 注入（而非 argv），job-runner 读入后即从自身 env 抹除，防止继承给 swift/ffmpeg/paddle 孙进程。
    // NoEntry（用户未配置）由 read_secret 归一化为不注入、交 core 报"缺密钥"；其他错误（如 Linux
    // Secret Service 守护进程不可用）经 `?` 明确上抛，不静默当成未配置。
    if let Some(v) = secrets::read_secret("apiKey")? {
        cmd.env("BN_API_KEY", v);
    }
    if let Some(v) = secrets::read_secret("sessdata")? {
        cmd.env("BN_SESSDATA", v);
    }
    // 注入下载器解析出的跨平台二进制路径（mac 下均为 None、不注入，job-runner 回落 swift+vision）。
    if let Some(p) = &bins.paddle_bin {
        cmd.env("PADDLE_BIN", p);
    }
    if let Some(m) = &bins.paddle_models {
        cmd.env("PADDLE_MODELS", m);
    }
    if let Some(f) = &bins.ffmpeg {
        cmd.env("FFMPEG_PATH", f);
    }
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    // 子进程随 Child 句柄 drop 而被 kill：用户关窗/前端断开导致本 future 被取消时，
    // 避免遗留 node 孤儿进程在后台继续下载/烧 LLM token。
    cmd.kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| format!("启动内核失败: {e}"))?;
    let stdout = child.stdout.take().ok_or("无法捕获内核 stdout")?;

    // 必须持续消费 stderr：否则内核多集运行时往 stderr 写日志会写满 OS pipe buffer，
    // 反向阻塞内核进程导致假死。分离任务异步读取（best-effort，拿不到不阻断主流程）。
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut err_lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = err_lines.next_line().await {
                log::info!(target: "core", "{line}");
            }
        });
    }

    let mut lines = BufReader::new(stdout).lines();

    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        if line.trim().is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) {
            let _ = on_event.send(val);
        }
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("内核退出码 {:?}", status.code()));
    }
    Ok(())
}

// 打开 OS 日志目录（用系统文件管理器），供用户自助导出日志排障。
// 经 Rust command 封装而非前端直接用 opener JS API：路径在 Rust 侧解析、前端无需 opener capability，
// 与本项目"前端尽量不直接持有系统资源句柄"的取向一致。
#[tauri::command]
fn open_log_dir(app: tauri::AppHandle) -> Result<(), String> {
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("获取日志目录失败: {e}"))?;
    app.opener()
        .open_path(dir.to_string_lossy().into_owned(), None::<String>)
        .map_err(|e| format!("打开日志目录失败: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    // 单实例守卫必须最先注册：重复启动时第二个实例触发回调后自行退出，仅保留首个实例。
    // 既符合单用户桌面工具的预期，也避免多实例并发写 binaries 下载临时文件互相损坏。
    // mobile 不支持该插件，用 #[cfg(desktop)] 隔离。
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 还原并聚焦已有主窗口（可能被最小化或隐藏到托盘）；状态过渡期调用可能失败，忽略返回值防 panic。
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));

        // P2.1 自动更新：updater 提供「检查/下载/安装」更新包能力，process 提供安装后 relaunch 重启。
        // 仅桌面注册（移动端无 updater 插件，对应 Cargo 的 target cfg 依赖）；
        // 前端经设置页「检查更新」入口与启动静默检查触发，签名校验依赖 tauri.conf 的 plugins.updater.pubkey。
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init());
    }

    // 日志：release 与 debug 均落盘到 OS 日志目录（分发后用户可经"打开日志目录"导出排障）；
    // debug 额外输出 stdout 便于开发观察；单文件上限 5MB 防长期使用日志无限增长撑爆磁盘。
    let mut log_targets = vec![Target::new(TargetKind::LogDir {
        file_name: Some("bili-notes".into()),
    })];
    if cfg!(debug_assertions) {
        log_targets.push(Target::new(TargetKind::Stdout));
    }

    builder
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets(log_targets)
                .level(log::LevelFilter::Info)
                .max_file_size(5_000_000)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            start_job,
            open_log_dir,
            secrets::set_secret,
            secrets::has_secret,
            secrets::delete_secret
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
