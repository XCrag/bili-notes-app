// PaddleOCR-json / ffmpeg 等跨平台二进制的「首次运行按需下载」管理。
// local-first：分发包不内置大体积二进制，首次运行时按平台下载到 appLocalDataDir/bin。
//
// ⚠️ 开发机限制（mac）：真实下载源可用性、解压、Linux glibc 兼容、跨平台路径权限均无法在 mac 上验证；
// 本模块在 mac 仅做 cargo 编译 + 机制单测（SHA256 校验 / 解压 / chmod 逻辑）。真实 URL 已尽量填入
// 已知稳定源，但 SHA256 为占位——必须在目标机 / CI 下载真实文件算出后填入，方可启用校验。

#![allow(dead_code)] // 部分 spec 字段/格式分支按平台条件编译，非当前平台分支在本平台视作未用，保留以支持跨平台

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::ipc::Channel;

// 占位 SHA256：全 0 表示「尚未填真实校验和」。verify 遇到它会跳过校验并告警，
// 让目标机能先验证下载 / 解压流程跑通，再补真实 hash 启用校验。
const SHA256_PLACEHOLDER: &str = "0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Clone, Copy)]
enum ArchiveKind {
    SevenZ,
    Zip,
    TarXz,
}

struct BinarySpec {
    name: &'static str,
    archive_url: &'static str,
    sha256: &'static str,
    kind: ArchiveKind,
    // 解压后可执行文件相对 bin_dir 的路径（含压缩包顶层目录）。目标机按真实包结构校准。
    exe_rel: &'static str,
    // paddle 的模型库目录相对 bin_dir 路径（ffmpeg 为 None）。
    models_rel: Option<&'static str>,
}

#[derive(Default)]
pub struct BinaryPaths {
    pub paddle_bin: Option<PathBuf>,
    pub paddle_models: Option<PathBuf>,
    pub ffmpeg: Option<PathBuf>,
}

// 下载进度事件，经 Channel 透传给前端展示。tag+kebab-case 与内核 ProgressEvent 风格一致。
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum DownloadEvent {
    DownloadStart { name: String, total: Option<u64> },
    DownloadProgress { name: String, downloaded: u64, total: Option<u64> },
    DownloadExtract { name: String },
    DownloadDone { name: String },
}

fn emit(ch: &Channel<serde_json::Value>, evt: DownloadEvent) {
    if let Ok(v) = serde_json::to_value(evt) {
        let _ = ch.send(v);
    }
}

// 按当前平台返回需确保就绪的二进制清单。mac 用内置 swift + Apple Vision，无需下载。
fn platform_specs() -> Vec<BinarySpec> {
    #[cfg(target_os = "windows")]
    {
        vec![
            BinarySpec {
                name: "paddle",
                archive_url: "https://github.com/hiroi-sora/PaddleOCR-json/releases/download/v1.4.1/PaddleOCR-json_v1.4.1_windows_x64.7z",
                sha256: SHA256_PLACEHOLDER,
                kind: ArchiveKind::SevenZ,
                exe_rel: "PaddleOCR-json_v.1.4.1/PaddleOCR-json.exe",
                models_rel: Some("PaddleOCR-json_v.1.4.1/models"),
            },
            BinarySpec {
                name: "ffmpeg",
                archive_url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip",
                sha256: SHA256_PLACEHOLDER,
                kind: ArchiveKind::Zip,
                exe_rel: "ffmpeg-master-latest-win64-lgpl/bin/ffmpeg.exe",
                models_rel: None,
            },
        ]
    }
    #[cfg(target_os = "linux")]
    {
        // ⚠️ PaddleOCR-json 无官方 Linux 预编译（需 Docker / 自编译）——目标机阶段确认可信源后补 paddle spec。
        vec![BinarySpec {
            name: "ffmpeg",
            archive_url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-lgpl.tar.xz",
            sha256: SHA256_PLACEHOLDER,
            kind: ArchiveKind::TarXz,
            exe_rel: "ffmpeg-master-latest-linux64-lgpl/bin/ffmpeg",
            models_rel: None,
        }]
    }
    #[cfg(target_os = "macos")]
    {
        Vec::new()
    }
}

// 「安装完整」就绪标记路径。解压 + chmod 全部成功后才写入，使就绪判断不依赖单个 exe 是否存在
// ——exe 存在 ≠ 解压完整：解压中途崩溃/断电可能只落地了部分文件，此时 exists(exe) 会把半成品
// 误判为就绪并永久跳过重装（非自愈死锁）。改用本标记可保证「标记存在 ⟺ 上次安装完整」。
fn ready_marker(bin_dir: &Path, name: &str) -> PathBuf {
    bin_dir.join(format!(".{name}.ready"))
}

// 确保当前平台所需二进制就绪：逐项检测，缺则下载→校验→解压→chmod，返回各路径供注入内核 env。
pub async fn ensure_binaries(
    bin_dir: &Path,
    on_progress: &Channel<serde_json::Value>,
) -> Result<BinaryPaths, String> {
    tokio::fs::create_dir_all(bin_dir)
        .await
        .map_err(|e| format!("创建 bin 目录失败: {e}"))?;
    for spec in platform_specs() {
        if ready_marker(bin_dir, spec.name).exists() {
            continue; // 已有就绪标记（上次安装完整），跳过
        }
        download_and_extract(bin_dir, &spec, on_progress).await?;
    }
    Ok(resolve_paths(bin_dir))
}

fn resolve_paths(bin_dir: &Path) -> BinaryPaths {
    let mut paths = BinaryPaths::default();
    for spec in platform_specs() {
        let exe = bin_dir.join(spec.exe_rel);
        if !exe.exists() {
            continue;
        }
        match spec.name {
            "paddle" => {
                paths.paddle_bin = Some(exe);
                paths.paddle_models = spec.models_rel.map(|m| bin_dir.join(m));
            }
            "ffmpeg" => paths.ffmpeg = Some(exe),
            _ => {}
        }
    }
    paths
}

async fn download_and_extract(
    bin_dir: &Path,
    spec: &BinarySpec,
    on_progress: &Channel<serde_json::Value>,
) -> Result<(), String> {
    let tmp = bin_dir.join(format!("{}.download.tmp", spec.name));
    let _ = tokio::fs::remove_file(&tmp).await; // 清理可能残留的旧 tmp

    // 任一步失败都清掉 tmp、整体留待下次重下（不做半成品续传，保证一致性）。
    if let Err(e) = download_with_progress(spec, &tmp, on_progress).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e);
    }
    if let Err(e) = verify_sha256(&tmp, spec.sha256) {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e);
    }

    emit(on_progress, DownloadEvent::DownloadExtract { name: spec.name.to_string() });
    let extracted = extract_archive(&tmp, bin_dir, spec.kind);
    let _ = tokio::fs::remove_file(&tmp).await; // 解压后删 archive（无论成败）
    extracted?;

    #[cfg(unix)]
    set_executable(&bin_dir.join(spec.exe_rel))?;

    // 解压 + 权限全部成功后才写就绪标记（最后一步、原子落地）：标记存在 ⟺ 本次安装完整。
    // 解压中途失败则无标记，下次重新下载解压覆盖，避免半成品 exe 被 exists() 误判为就绪。
    std::fs::write(ready_marker(bin_dir, spec.name), b"")
        .map_err(|e| format!("写就绪标记失败: {e}"))?;

    emit(on_progress, DownloadEvent::DownloadDone { name: spec.name.to_string() });
    Ok(())
}

async fn download_with_progress(
    spec: &BinarySpec,
    dest: &Path,
    on_progress: &Channel<serde_json::Value>,
) -> Result<(), String> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    let resp = reqwest::get(spec.archive_url)
        .await
        .map_err(|e| format!("下载 {} 失败: {e}", spec.name))?;
    if !resp.status().is_success() {
        return Err(format!("下载 {} 失败: HTTP {}", spec.name, resp.status()));
    }
    let total = resp.content_length();
    emit(on_progress, DownloadEvent::DownloadStart { name: spec.name.to_string(), total });

    let mut file = tokio::fs::File::create(dest)
        .await
        .map_err(|e| format!("创建临时文件失败: {e}"))?;
    let mut stream = resp.bytes_stream();
    let mut downloaded: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("下载流中断: {e}"))?;
        file.write_all(&chunk).await.map_err(|e| format!("写入临时文件失败: {e}"))?;
        downloaded += chunk.len() as u64;
        emit(on_progress, DownloadEvent::DownloadProgress { name: spec.name.to_string(), downloaded, total });
    }
    file.flush().await.map_err(|e| format!("刷新临时文件失败: {e}"))?;
    Ok(())
}

// 流式算 SHA256 比对（大文件不全读入内存）。占位 SHA256 时跳过校验并告警。
fn verify_sha256(path: &Path, expected: &str) -> Result<(), String> {
    if expected.is_empty() || expected == SHA256_PLACEHOLDER {
        log::warn!("跳过 SHA256 校验（占位值）：生产环境必须填真实校验和 — {path:?}");
        return Ok(());
    }
    let mut file = std::fs::File::open(path).map_err(|e| format!("打开文件算校验和失败: {e}"))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).map_err(|e| format!("读取文件算校验和失败: {e}"))?;
    let actual = format!("{:x}", hasher.finalize());
    if !actual.eq_ignore_ascii_case(expected) {
        return Err(format!("SHA256 校验失败：期望 {expected}，实际 {actual}"));
    }
    Ok(())
}

fn extract_archive(archive: &Path, dest: &Path, kind: ArchiveKind) -> Result<(), String> {
    match kind {
        ArchiveKind::SevenZ => extract_7z(archive, dest),
        ArchiveKind::Zip => extract_zip(archive, dest),
        ArchiveKind::TarXz => extract_tar_xz(archive, dest),
    }
}

fn extract_7z(archive: &Path, dest: &Path) -> Result<(), String> {
    sevenz_rust::decompress_file(archive, dest).map_err(|e| format!("解压 7z 失败: {e}"))
}

fn extract_zip(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive).map_err(|e| format!("打开 zip 失败: {e}"))?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("读取 zip 失败: {e}"))?;
    zip.extract(dest).map_err(|e| format!("解压 zip 失败: {e}"))
}

// 纯 Rust 解 .tar.xz：lzma-rs 解 xz → tar 解包，避免 libarchive / liblzma 的 C 依赖。
fn extract_tar_xz(archive: &Path, dest: &Path) -> Result<(), String> {
    use std::io::BufReader;
    let file = std::fs::File::open(archive).map_err(|e| format!("打开 tar.xz 失败: {e}"))?;
    let mut decompressed = Vec::new();
    lzma_rs::xz_decompress(&mut BufReader::new(file), &mut decompressed)
        .map_err(|e| format!("解压 xz 失败: {e:?}"))?;
    let mut tar = tar::Archive::new(&decompressed[..]);
    tar.unpack(dest).map_err(|e| format!("解包 tar 失败: {e}"))
}

#[cfg(unix)]
pub(crate) fn set_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = std::fs::metadata(path)
        .map_err(|e| format!("读取权限失败: {e}"))?
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(path, perms).map_err(|e| format!("设置可执行权限失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ready_marker_gates_half_extracted() {
        // 半成品场景：exe 已落地但无 ready 标记 → 必须判未就绪（防止崩溃后半成品被误判完整）。
        let dir = std::env::temp_dir().join("bn_ready_marker_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("tool.exe"), b"partial").unwrap();
        assert!(!ready_marker(&dir, "tool").exists(), "无标记时应判未就绪");
        std::fs::write(ready_marker(&dir, "tool"), b"").unwrap();
        assert!(ready_marker(&dir, "tool").exists(), "写入标记后应判就绪");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn placeholder_sha256_skips_verify() {
        let tmp = std::env::temp_dir().join("bn_sha_placeholder_test");
        std::fs::write(&tmp, b"anything").unwrap();
        assert!(verify_sha256(&tmp, SHA256_PLACEHOLDER).is_ok());
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn sha256_verify_correct_and_wrong() {
        let tmp = std::env::temp_dir().join("bn_sha_verify_test");
        std::fs::write(&tmp, b"hello").unwrap();
        // "hello" 的 SHA256
        let correct = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        assert!(verify_sha256(&tmp, correct).is_ok());
        assert!(verify_sha256(&tmp, &"a".repeat(64)).is_err());
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn tar_xz_extract_roundtrip() {
        // 造 tar（含一个文件）→ xz 压缩 → extract_tar_xz 解压 → 校验内容还原。
        let dir = std::env::temp_dir().join("bn_tarxz_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let mut tar_buf = Vec::new();
        {
            let content = b"paddle-mock-binary";
            let mut builder = tar::Builder::new(&mut tar_buf);
            let mut header = tar::Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, "inner/file.txt", &content[..]).unwrap();
            builder.finish().unwrap();
        }
        let mut xz_buf = Vec::new();
        lzma_rs::xz_compress(&mut &tar_buf[..], &mut xz_buf).unwrap();
        let archive = dir.join("sample.tar.xz");
        std::fs::write(&archive, &xz_buf).unwrap();

        extract_tar_xz(&archive, &dir).unwrap();
        let extracted = std::fs::read_to_string(dir.join("inner/file.txt")).unwrap();
        assert_eq!(extracted, "paddle-mock-binary");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn chmod_sets_executable_bit() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = std::env::temp_dir().join("bn_chmod_test");
        std::fs::write(&tmp, b"#!/bin/sh\n").unwrap();
        set_executable(&tmp).unwrap();
        let mode = std::fs::metadata(&tmp).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111); // 三个 x 位都置上
        let _ = std::fs::remove_file(&tmp);
    }
}
