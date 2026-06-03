// P1.1 密钥加密存储：apiKey / sessdata 等敏感凭据存入系统钥匙串（macOS Keychain /
// Windows Credential Manager / Linux Secret Service），替代明文落盘的 settings.json。
//
// 安全模型（"零信任前端"）：前端只持有"是否已配置"这一状态、永不接收明文。
// 写入由用户在设置弹窗输入那一刻经 set_secret 完成；读取（start_job 注入子进程）全在 Rust 侧闭环，
// 与 P0.1（密钥走 env 而非 argv、读后自毁）共同构成密钥从存到用的完整安全闭环。
use keyring::{Entry, Error as KeyringError};

// 钥匙串服务名。与 Tauri identifier 解耦的独立常量：P1.3 调整 identifier 时不影响已存凭据。
const KEYRING_SERVICE: &str = "bili-notes-app";

fn entry(name: &str) -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, name).map_err(|e| format!("初始化钥匙串条目失败: {e}"))
}

/// 供 Rust 内部（start_job）读取明文凭据。
/// NoEntry 归一化为 Ok(None)（用户未配置，属正常）；其余错误（如 Linux Secret Service
/// 守护进程缺失）明确上抛，不静默当成"未配置"，避免掩盖系统级故障。
pub fn read_secret(name: &str) -> Result<Option<String>, String> {
    match entry(name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取密钥失败（系统密钥库可能不可用）: {e}")),
    }
}

/// 写入敏感凭据。value 为空时按删除处理（防呆；前端正常路径走 delete_secret）。
#[tauri::command]
pub fn set_secret(name: String, value: String) -> Result<(), String> {
    let entry = entry(&name)?;
    if value.is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(e) => Err(format!("清除密钥失败: {e}")),
        };
    }
    entry
        .set_password(&value)
        .map_err(|e| format!("保存密钥失败（系统密钥库可能不可用）: {e}"))
}

/// 仅返回"是否已配置"，绝不回传明文。服务不可用时保守返回 false：
/// 前端据此显示"未配置"，用户重新保存时若服务确不可用，会在 set_secret 阶段得到明确报错。
#[tauri::command]
pub fn has_secret(name: String) -> bool {
    match Entry::new(KEYRING_SERVICE, &name) {
        Ok(e) => e.get_password().is_ok(),
        Err(_) => false,
    }
}

/// 删除凭据。NoEntry 视为成功（幂等）。
#[tauri::command]
pub fn delete_secret(name: String) -> Result<(), String> {
    match entry(&name)?.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除密钥失败: {e}")),
    }
}
