//! v0.8 追加：自动检查更新与一键升级后端。
//!
//! 两个 Tauri 命令（在 `lib.rs` 注册，均由本模块实现，**不返回 `Err`**，业务失败放在返回的
//! `status: "error"` + 中文 `message` 里）：
//!
//! - `check_update_cmd(request: CheckUpdateRequest) -> UpdateCheckOutcome`
//!   读取 GitHub Releases API（`/releases/latest`）或简单 manifest，比较版本并挑选 Windows 安装包。
//! - `install_update_cmd(app, request: InstallUpdateRequest) -> InstallUpdateOutcome`
//!   流式下载 `.exe` 到 `%TEMP%/ReadLadder-update/<safe basename>`，校验大小与 SHA-256，
//!   可选地启动安装器并在约 800ms 后退出当前应用，以便安装器覆盖文件。
//!
//! 版本比较只比较去掉 `v` 前缀后的数字段（`v0.9.0` > `0.8.0`；`0.10.0` > `0.9.9`）；
//! 预发布后缀（`-rc.1` / `+build`）在比较时忽略。
//!
//! 本模块不读写数据库，不依赖 `AppState`；所有网络与文件 I/O 都有中文错误消息与上限保护，
//! 所有不依赖网络的逻辑都拆成纯函数以便单元测试。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 安装包下载目录名（位于 `std::env::temp_dir()` 下）。
pub const UPDATE_DIR_NAME: &str = "ReadLadder-update";
/// 安装包大小上限（300 MB）。
pub const MAX_INSTALLER_BYTES: u64 = 300 * 1024 * 1024;
/// 检查更新：连接超时（秒）。
pub const CHECK_CONNECT_TIMEOUT_SECS: u64 = 8;
/// 检查更新：总超时（秒）。
pub const CHECK_TOTAL_TIMEOUT_SECS: u64 = 20;
/// 下载安装包：连接超时（秒）。
pub const DOWNLOAD_CONNECT_TIMEOUT_SECS: u64 = 15;
/// 下载安装包：总超时（秒）。
pub const DOWNLOAD_TOTAL_TIMEOUT_SECS: u64 = 900;
/// 启动安装器后延迟退出当前应用的毫秒数。
pub const LAUNCH_EXIT_DELAY_MS: u64 = 800;
/// 更新 feed 响应体上限（2 MB）。
pub const MAX_FEED_BYTES: usize = 2 * 1024 * 1024;

const GITHUB_ACCEPT: &str = "application/vnd.github+json";

// ---------------------------------------------------------------------------
// 请求 / 响应类型（serde camelCase，与前端 task-20 的 invoke 契约一致）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckUpdateRequest {
    #[serde(default)]
    pub feed_url: String,
    #[serde(default)]
    pub current_version: Option<String>,
}

/// 一个可下载的安装包资产（来自 feed）。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAsset {
    pub name: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// 已规范化为 64 位小写十六进制（不含 `sha256:` 前缀）；feed 未提供或格式无效时为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

/// `check_update_cmd` 的返回；**永不通过 Err 表达业务失败**。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckOutcome {
    /// `update_available` | `up_to_date` | `error`
    pub status: String,
    pub current_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset: Option<UpdateAsset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallUpdateRequest {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub file_name: String,
    /// 可选：期望的 SHA-256（可带 `sha256:` 前缀，大小写不敏感）；提供则必须一致。
    #[serde(default)]
    pub sha256: Option<String>,
    /// false = 仅下载并返回路径；true = 下载后启动安装器并退出应用。
    #[serde(default)]
    pub launch: bool,
}

/// `install_update_cmd` 的返回；**永不通过 Err 表达业务失败**。
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallUpdateOutcome {
    /// `downloaded` | `launched` | `error`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub launched: bool,
}

fn check_error(current_version: &str, message: impl Into<String>) -> UpdateCheckOutcome {
    UpdateCheckOutcome {
        status: "error".to_string(),
        current_version: current_version.to_string(),
        latest_version: None,
        release_url: None,
        notes: None,
        asset: None,
        message: Some(message.into()),
    }
}

fn install_error(message: impl Into<String>) -> InstallUpdateOutcome {
    InstallUpdateOutcome {
        status: "error".to_string(),
        path: None,
        message: Some(message.into()),
        launched: false,
    }
}

// ---------------------------------------------------------------------------
// 版本比较（纯函数）
// ---------------------------------------------------------------------------

/// 把版本字符串解析为数字段：去空白、去 `v`/`V` 前缀、忽略 `-pre`/`+build` 后缀，
/// 按 `.` 拆分并要求每段都是纯数字。空串或非数字段返回中文错误。
pub fn parse_version_parts(raw: &str) -> Result<Vec<u64>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("版本号为空".to_string());
    }
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let core = without_v.split(['-', '+']).next().unwrap_or("").trim();
    if core.is_empty() {
        return Err(format!("版本号格式无效：{trimmed}"));
    }
    let mut parts = Vec::new();
    for piece in core.split('.') {
        if piece.is_empty() || piece.len() > 9 || !piece.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("版本号格式无效：{trimmed}"));
        }
        let n: u64 = piece
            .parse()
            .map_err(|_| format!("版本号格式无效：{trimmed}"))?;
        parts.push(n);
    }
    if parts.is_empty() {
        return Err(format!("版本号格式无效：{trimmed}"));
    }
    Ok(parts)
}

fn parts_to_version(parts: &[u64]) -> String {
    parts
        .iter()
        .map(|p| p.to_string())
        .collect::<Vec<_>>()
        .join(".")
}

/// 规范化版本号：`v0.9.0` → `0.9.0`，`0.9.0-rc.1` → `0.9.0`。
pub fn canonical_version(raw: &str) -> Result<String, String> {
    let parts = parse_version_parts(raw)?;
    Ok(parts_to_version(&parts))
}

fn compare_parts(a: &[u64], b: &[u64]) -> Ordering {
    let len = a.len().max(b.len());
    for i in 0..len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        match x.cmp(&y) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    Ordering::Equal
}

/// 比较两个版本号（数字段逐段比较，缺省段按 0 补齐）：返回 `latest` 相对 `current` 的次序。
pub fn compare_versions(latest: &str, current: &str) -> Result<Ordering, String> {
    let a = parse_version_parts(latest)?;
    let b = parse_version_parts(current)?;
    Ok(compare_parts(&a, &b))
}

// ---------------------------------------------------------------------------
// URL / 文件名 / SHA-256 校验（纯函数）
// ---------------------------------------------------------------------------

/// 校验并返回去掉首尾空白的 http/https URL；拒绝其它协议、控制字符与空主机名。
///
/// 允许：`http://host[:port][/path][?query][#frag]`、`https://...`、IPv6 字面量、端口。
/// 拒绝：`file://`、`ftp://`、`javascript:`、含空白/控制字符、无主机名、含 `@` 的 userinfo。
pub fn validate_http_url(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("更新地址为空。".to_string());
    }
    if s.len() > 2048 {
        return Err("更新地址过长。".to_string());
    }
    if s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("更新地址格式无效。".to_string());
    }
    let lower = s.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &s[8..]
    } else if lower.starts_with("http://") {
        &s[7..]
    } else {
        return Err("更新地址必须以 http:// 或 https:// 开头。".to_string());
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.starts_with(':') {
        return Err("更新地址缺少主机名。".to_string());
    }
    if !host.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || matches!(c, '.' | '-' | '_' | ':' | '[' | ']' | '%')
    }) {
        return Err("更新地址格式无效。".to_string());
    }
    Ok(s.to_string())
}

/// 把 `sha256:` 前缀（大小写不敏感）去掉并转小写；必须是 64 位十六进制，否则 None。
pub fn normalize_sha256(raw: &str) -> Option<String> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    let body = if bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"sha256:") {
        &s[7..]
    } else {
        s
    };
    let normalized = body.trim().to_ascii_lowercase();
    if normalized.len() == 64 && normalized.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(normalized)
    } else {
        None
    }
}

/// 安装包文件名是否为可选的 Windows 安装包：`.exe` 结尾，排除 portable / `.sig` / `.sha256`。
pub fn is_installer_asset_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if !lower.ends_with(".exe") || lower.len() <= 4 {
        return false;
    }
    if lower.contains("portable") {
        return false;
    }
    if lower.contains(".sig") || lower.contains(".sha256") {
        return false;
    }
    true
}

/// 从 feed 的 assets 中挑安装包：优先名字含 `setup` 的 `.exe`，其次第一个可用 `.exe`。
/// 排除 `portable`、`.sig`、`.sha256` 以及所有非 `.exe` 文件。
pub fn select_update_asset(assets: &[UpdateAsset]) -> Option<&UpdateAsset> {
    let eligible: Vec<&UpdateAsset> = assets
        .iter()
        .filter(|a| is_installer_asset_name(&a.name))
        .collect();
    if eligible.is_empty() {
        return None;
    }
    if let Some(setup) = eligible
        .iter()
        .copied()
        .find(|a| a.name.to_ascii_lowercase().contains("setup"))
    {
        return Some(setup);
    }
    eligible.first().copied()
}

fn is_reserved_device_stem(stem: &str) -> bool {
    let base = stem
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// 安全化安装包文件名：只允许单一文件名、`.exe` 结尾；拒绝路径分隔符、`..`、盘符、
/// Windows 非法字符、控制字符、保留设备名与过长名字。返回可直接 `join` 的 basename。
pub fn safe_installer_file_name(file_name: &str) -> Result<String, String> {
    let raw = file_name.trim();
    if raw.is_empty() {
        return Err("安装包文件名为空。".to_string());
    }
    if raw.len() > 180 {
        return Err("安装包文件名过长。".to_string());
    }
    if raw.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            )
    }) {
        return Err("安装包文件名包含非法字符（禁止路径穿越）。".to_string());
    }
    if raw.contains("..") {
        return Err("安装包文件名无效（禁止路径穿越）。".to_string());
    }
    let lower = raw.to_ascii_lowercase();
    if !lower.ends_with(".exe") {
        return Err("只允许下载 .exe 安装包。".to_string());
    }
    let stem = &raw[..raw.len() - 4];
    if stem.trim().is_empty() {
        return Err("安装包文件名无效。".to_string());
    }
    if is_reserved_device_stem(stem) {
        return Err("安装包文件名无效（系统保留名称）。".to_string());
    }
    Ok(raw.to_string())
}

fn user_agent() -> String {
    format!("ReadLadder/{}", env!("CARGO_PKG_VERSION"))
}

// ---------------------------------------------------------------------------
// feed 解析与版本评估（纯函数）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRelease {
    /// feed 里原始版本文本（如 `v0.9.0`）。
    pub raw_version: String,
    /// 规范化后的版本（如 `0.9.0`）。
    pub version: String,
    pub notes: Option<String>,
    pub release_url: Option<String>,
    pub assets: Vec<UpdateAsset>,
}

fn non_empty_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn parse_feed_assets(value: Option<&Value>) -> Vec<UpdateAsset> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(name) = non_empty_str(obj, "name") else {
            continue;
        };
        // GitHub Releases API 的资产同时有 `url`（API 端点）与 `browser_download_url`（真实下载）；
        // 简单 manifest 用 `url` 或 `browser_download_url`。一律优先 browser_download_url。
        let url = non_empty_str(obj, "browser_download_url")
            .or_else(|| non_empty_str(obj, "url"))
            .unwrap_or("");
        if url.is_empty() {
            continue;
        }
        let size = obj.get("size").and_then(Value::as_u64);
        let sha256 = non_empty_str(obj, "sha256")
            .and_then(normalize_sha256)
            .or_else(|| non_empty_str(obj, "digest").and_then(normalize_sha256));
        out.push(UpdateAsset {
            name: name.to_string(),
            url: url.to_string(),
            size,
            sha256,
        });
    }
    out
}

/// 解析更新 feed：兼容 GitHub Releases API（`tag_name`/`name`、`body`、`html_url`、
/// `assets[].browser_download_url/digest`）与简单 manifest（`version|tag_name`、
/// `notes|body`、`releaseUrl|html_url`、`assets[].url|browser_download_url`、`sha256|digest`）。
pub fn parse_release_feed(value: &Value) -> Result<ParsedRelease, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "发布信息格式无效（应为 JSON 对象）。".to_string())?;

    // GitHub：tag_name（名称）→ 简单 manifest：version → 兜底：name 只有在看起来像版本号时采用。
    let raw_version = non_empty_str(obj, "tag_name")
        .or_else(|| non_empty_str(obj, "version"))
        .or_else(|| {
            non_empty_str(obj, "name").filter(|n| parse_version_parts(n).is_ok())
        })
        .ok_or_else(|| "发布信息缺少版本号。".to_string())?
        .to_string();
    let version = canonical_version(&raw_version)
        .map_err(|_| format!("发布信息中的版本号格式无效：{raw_version}"))?;
    let notes = non_empty_str(obj, "notes")
        .or_else(|| non_empty_str(obj, "body"))
        .map(str::to_string);
    let release_url = non_empty_str(obj, "releaseUrl")
        .or_else(|| non_empty_str(obj, "html_url"))
        .map(str::to_string)
        .and_then(|raw| validate_http_url(&raw).ok());
    let assets = parse_feed_assets(obj.get("assets"));
    Ok(ParsedRelease {
        raw_version,
        version,
        notes,
        release_url,
        assets,
    })
}

/// 用已解析的 feed JSON 与当前版本得到 `UpdateCheckOutcome`（不发网络；供 `check_update`
/// 与单元测试使用）。错误都落在 `status: "error"` + 中文 `message`，不 panic。
pub fn evaluate_release_feed(value: &Value, current_raw: &str) -> UpdateCheckOutcome {
    let current_raw = current_raw.trim();
    let current = match canonical_version(current_raw) {
        Ok(v) => v,
        Err(_) => {
            return check_error(
                current_raw,
                format!("当前版本号格式无效：{current_raw}"),
            )
        }
    };
    let release = match parse_release_feed(value) {
        Ok(r) => r,
        Err(msg) => return check_error(&current, msg),
    };
    let newer = match compare_versions(&release.raw_version, current_raw) {
        Ok(Ordering::Greater) => true,
        Ok(_) => false,
        Err(msg) => return check_error(&current, msg),
    };
    if !newer {
        return UpdateCheckOutcome {
            status: "up_to_date".to_string(),
            current_version: current,
            latest_version: Some(release.version),
            release_url: release.release_url,
            notes: release.notes,
            asset: None,
            message: None,
        };
    }
    let Some(asset) = select_update_asset(&release.assets) else {
        return check_error(&current, "发布中没有可用的安装包。");
    };
    if validate_http_url(&asset.url).is_err() {
        return check_error(&current, "发布信息中的安装包地址无效。");
    }
    UpdateCheckOutcome {
        status: "update_available".to_string(),
        current_version: current,
        latest_version: Some(release.version),
        release_url: release.release_url,
        notes: release.notes,
        asset: Some(asset.clone()),
        message: None,
    }
}

// ---------------------------------------------------------------------------
// HTTP：检查更新
// ---------------------------------------------------------------------------

fn feed_status_message(status: u16) -> String {
    match status {
        404 => "更新地址不存在（HTTP 404），请检查更新源设置。".to_string(),
        403 | 429 => format!("更新服务请求受限（HTTP {status}），请稍后重试。"),
        500..=599 => format!("更新服务暂时不可用（HTTP {status}），请稍后重试。"),
        other => format!("检查更新失败（HTTP {other}）。"),
    }
}

fn feed_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(CHECK_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(CHECK_TOTAL_TIMEOUT_SECS))
        .build()
        .map_err(|_| "无法初始化更新检查请求，请稍后重试。".to_string())
}

fn fetch_feed_text(url: &str, user_agent: &str) -> Result<String, String> {
    let client = feed_client()?;
    let resp = client
        .get(url)
        .header(reqwest::header::USER_AGENT, user_agent)
        .header(reqwest::header::ACCEPT, GITHUB_ACCEPT)
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                "检查更新超时，请检查网络后重试。".to_string()
            } else if e.is_connect() {
                "无法连接更新服务器，请检查网络后重试。".to_string()
            } else {
                "检查更新失败，请检查网络后重试。".to_string()
            }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(feed_status_message(status.as_u16()));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_FEED_BYTES as u64 {
            return Err("更新信息过大，无法解析。".to_string());
        }
    }
    let text = resp.text().map_err(|e| {
        if e.is_timeout() {
            "读取更新信息超时，请稍后重试。".to_string()
        } else {
            "读取更新信息失败，请稍后重试。".to_string()
        }
    })?;
    if text.len() > MAX_FEED_BYTES {
        return Err("更新信息过大，无法解析。".to_string());
    }
    Ok(text)
}

/// 检查更新：校验 feedUrl → HTTP GET feed → 解析/比较/选包。不返回 Err。
pub fn check_update(request: &CheckUpdateRequest) -> UpdateCheckOutcome {
    let current_raw = request
        .current_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"));
    let current = match canonical_version(current_raw) {
        Ok(v) => v,
        Err(_) => {
            return check_error(
                current_raw,
                format!("当前版本号格式无效：{current_raw}"),
            )
        }
    };
    let feed_url = match validate_http_url(&request.feed_url) {
        Ok(u) => u,
        Err(msg) => return check_error(&current, msg),
    };
    let ua = format!("ReadLadder/{current}");
    let text = match fetch_feed_text(&feed_url, &ua) {
        Ok(t) => t,
        Err(msg) => return check_error(&current, msg),
    };
    let value: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => {
            return check_error(
                &current,
                "无法解析更新信息（返回内容不是有效的 JSON）。",
            )
        }
    };
    evaluate_release_feed(&value, &current)
}

// ---------------------------------------------------------------------------
// HTTP：下载安装包（流式、大小上限、SHA-256）
// ---------------------------------------------------------------------------

/// 下载目录：`%TEMP%/ReadLadder-update`。
pub fn update_download_dir() -> PathBuf {
    std::env::temp_dir().join(UPDATE_DIR_NAME)
}

fn download_status_message(status: u16) -> String {
    match status {
        404 => "安装包下载地址不存在（HTTP 404），请稍后重试或联系发布者。".to_string(),
        403 | 429 => format!("下载请求受限（HTTP {status}），请稍后重试。"),
        500..=599 => format!("下载服务器暂时不可用（HTTP {status}），请稍后重试。"),
        other => format!("下载安装包失败（HTTP {other}）。"),
    }
}

/// 把 reader 流式写入 `dest`，同时计算 SHA-256 并执行字节上限。出错时尽力删除 `dest`。
///
/// - 超过 `max_bytes` → 中文错误（删除文件）；
/// - `expected_sha` 提供且不匹配 → `SHA-256 不匹配` 中文错误（删除文件）；
/// - 成功返回写入总字节数；`expected_sha` 为 None 时只计算不校验。
fn stream_to_file(
    mut reader: impl Read,
    dest: &Path,
    expected_sha: Option<&str>,
    max_bytes: u64,
) -> Result<u64, String> {
    let mut file = File::create(dest).map_err(|e| format!("无法创建下载文件：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) => {
                let _ = fs::remove_file(dest);
                return Err(
                    if e.kind() == std::io::ErrorKind::TimedOut
                        || e.kind() == std::io::ErrorKind::WouldBlock
                    {
                        "下载安装包超时，请检查网络后重试。".to_string()
                    } else {
                        "下载安装包失败：传输中断，请检查网络后重试。".to_string()
                    },
                );
            }
        };
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > max_bytes {
            let _ = fs::remove_file(dest);
            return Err(if max_bytes == MAX_INSTALLER_BYTES {
                "安装包超过 300 MB 上限，已取消下载。".to_string()
            } else {
                "安装包超过大小上限，已取消下载。".to_string()
            });
        }
        hasher.update(&buf[..n]);
        if let Err(e) = file.write_all(&buf[..n]) {
            let _ = fs::remove_file(dest);
            return Err(format!("写入安装包失败：{e}"));
        }
    }
    if let Err(e) = file.flush() {
        let _ = fs::remove_file(dest);
        return Err(format!("写入安装包失败：{e}"));
    }
    drop(file);
    if let Some(expected) = expected_sha {
        let actual = hex::encode(hasher.finalize());
        if actual != expected {
            let _ = fs::remove_file(dest);
            return Err("安装包校验失败（SHA-256 不匹配），已删除下载文件。".to_string());
        }
    }
    Ok(total)
}

fn download_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(DOWNLOAD_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(DOWNLOAD_TOTAL_TIMEOUT_SECS))
        .build()
        .map_err(|_| "无法初始化下载请求，请稍后重试。".to_string())
}

fn download_url_to_file(
    url: &str,
    dest: &Path,
    expected_sha: Option<&str>,
) -> Result<u64, String> {
    let client = download_client()?;
    let resp = client
        .get(url)
        .header(reqwest::header::USER_AGENT, user_agent())
        .header(reqwest::header::ACCEPT, "application/octet-stream, */*")
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                "下载安装包超时，请检查网络后重试。".to_string()
            } else if e.is_connect() {
                "无法连接下载服务器，请检查网络后重试。".to_string()
            } else {
                "下载安装包失败，请检查网络后重试。".to_string()
            }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(download_status_message(status.as_u16()));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_INSTALLER_BYTES {
            return Err(format!(
                "安装包过大（{:.1} MB），超过 300 MB 上限，已取消下载。",
                len as f64 / 1_048_576.0
            ));
        }
    }
    stream_to_file(resp, dest, expected_sha, MAX_INSTALLER_BYTES)
}

/// 下载安装包到指定目录，供测试与 `download_installer` 复用：
/// 校验 URL/文件名/sha 格式 → 下载到 `<name>.part` → 校验 → rename 为最终 `<name>`。
/// 任何失败都会清理 `.part` 与同名旧文件。
fn download_installer_in(dir: &Path, request: &InstallUpdateRequest) -> Result<PathBuf, String> {
    let url = validate_http_url(&request.url)?;
    let file_name = safe_installer_file_name(&request.file_name)?;
    let expected_sha = match request
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            normalize_sha256(raw)
                .ok_or_else(|| "sha256 校验值格式无效（应为 64 位十六进制）。".to_string())?,
        ),
        None => None,
    };
    fs::create_dir_all(dir).map_err(|e| format!("无法创建更新下载目录：{e}"))?;
    let final_path = dir.join(&file_name);
    let part_path = dir.join(format!("{file_name}.part"));
    let _ = fs::remove_file(&part_path);
    match download_url_to_file(&url, &part_path, expected_sha.as_deref()) {
        Ok(_) => {
            if final_path.exists() {
                let _ = fs::remove_file(&final_path);
            }
            fs::rename(&part_path, &final_path).map_err(|e| {
                let _ = fs::remove_file(&part_path);
                format!("保存安装包失败：{e}")
            })?;
            Ok(final_path)
        }
        Err(msg) => {
            let _ = fs::remove_file(&part_path);
            let _ = fs::remove_file(&final_path);
            Err(msg)
        }
    }
}

/// 下载安装包到 `%TEMP%/ReadLadder-update/<safe basename>`。不启动安装器。
pub fn download_installer(request: &InstallUpdateRequest) -> Result<PathBuf, String> {
    download_installer_in(&update_download_dir(), request)
}

/// 执行“下载 → 可选启动安装器”的完整流程（由 `install_update_cmd` 调用）。不返回 Err。
///
/// - `launch=false`：成功 → `status="downloaded"` + `path`。
/// - `launch=true`：`Command::new(path).spawn()` 成功 → `status="launched"`、`launched=true`，
///   并 spawn 一个线程在约 `LAUNCH_EXIT_DELAY_MS`（800ms）后调用 `app.exit(0)`，让安装器
///   可以覆盖正在运行的程序文件；spawn 失败 → `status="error"` + 中文 `message`（保留下载文件）。
pub fn install_update(
    app: &tauri::AppHandle,
    request: &InstallUpdateRequest,
) -> InstallUpdateOutcome {
    let downloaded = match download_installer(request) {
        Ok(path) => path,
        Err(msg) => return install_error(msg),
    };
    let path_string = downloaded.to_string_lossy().to_string();
    if !request.launch {
        return InstallUpdateOutcome {
            status: "downloaded".to_string(),
            path: Some(path_string),
            message: None,
            launched: false,
        };
    }
    match std::process::Command::new(&downloaded).spawn() {
        Ok(_child) => {
            let app_for_exit = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(LAUNCH_EXIT_DELAY_MS));
                app_for_exit.exit(0);
            });
            InstallUpdateOutcome {
                status: "launched".to_string(),
                path: Some(path_string),
                message: None,
                launched: true,
            }
        }
        Err(e) => InstallUpdateOutcome {
            status: "error".to_string(),
            path: Some(path_string),
            message: Some(format!(
                "无法启动安装程序：{e}。请手动运行已下载的安装包。"
            )),
            launched: false,
        },
    }
}

// ---------------------------------------------------------------------------
// 单元测试（不访问外网；需要 HTTP 的用例只连 127.0.0.1 的临时本地服务器）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Cursor;
    use std::net::TcpListener;

    fn sha_hex(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn temp_test_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "rr_update_test_{tag}_{}_{}",
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    /// 启动一个只回应一次 HTTP 请求的本地服务器；返回 `http://127.0.0.1:<port>`。
    /// 只用于单元测试（请求 `GET <base>/...`），不访问外网。
    fn spawn_local_server(body: Vec<u8>) -> Option<String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
        let port = listener.local_addr().ok()?.port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = [0u8; 8192];
                let _ = stream.read(&mut buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });
        Some(format!("http://127.0.0.1:{port}"))
    }

    #[test]
    fn version_parsing_and_comparison() {
        assert_eq!(parse_version_parts("v0.9.0").unwrap(), vec![0, 9, 0]);
        assert_eq!(parse_version_parts("V1.2").unwrap(), vec![1, 2]);
        assert_eq!(
            parse_version_parts("0.9.0-rc.1").unwrap(),
            vec![0, 9, 0]
        );
        assert_eq!(parse_version_parts(" 0.8.0+build5 ").unwrap(), vec![0, 8, 0]);
        assert_eq!(canonical_version("v0.9.0").unwrap(), "0.9.0");
        assert_eq!(
            compare_versions("v0.9.0", "0.8.0").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.8.0", "v0.8.0").unwrap(),
            Ordering::Equal
        );
        assert_eq!(
            compare_versions("0.8", "0.8.0").unwrap(),
            Ordering::Equal
        );
        assert_eq!(
            compare_versions("0.10.0", "0.9.9").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("1.0.0", "0.9.9").unwrap(),
            Ordering::Greater
        );
        assert_eq!(
            compare_versions("0.7.9", "0.8.0").unwrap(),
            Ordering::Less
        );
        assert!(parse_version_parts("").is_err());
        assert!(parse_version_parts("abc").is_err());
        assert!(parse_version_parts("v0.x.1").is_err());
        assert!(parse_version_parts("1..2").is_err());
        assert!(compare_versions("0.9.0", "not-a-version").is_err());
    }

    #[test]
    fn github_release_feed_picks_setup_exe_and_normalizes_digest() {
        let digest = format!("sha256:{}", "AB".repeat(32));
        let feed = json!({
            "tag_name": "v0.9.0",
            "name": "ReadLadder 0.9.0",
            "body": "修复若干问题\n新增自动更新",
            "html_url": "https://github.com/acme/ReadLadder/releases/tag/v0.9.0",
            "assets": [
                {
                    "name": "ReadLadder_0.9.0_x64-portable.exe",
                    "browser_download_url": "https://example.com/portable.exe",
                    "size": 10,
                    "digest": "sha256:aaaa"
                },
                {
                    "name": "ReadLadder_0.9.0_x64-setup.exe",
                    "browser_download_url": "https://example.com/setup.exe",
                    "size": 1234,
                    "digest": digest
                },
                {
                    "name": "ReadLadder_0.9.0_x64-setup.exe.sig",
                    "browser_download_url": "https://example.com/setup.exe.sig"
                },
                {
                    "name": "ReadLadder_0.9.0_x64-setup.exe.sha256",
                    "browser_download_url": "https://example.com/setup.exe.sha256"
                },
                {
                    "name": "latest.json",
                    "browser_download_url": "https://example.com/latest.json"
                }
            ]
        });
        let out = evaluate_release_feed(&feed, "0.8.0");
        assert_eq!(out.status, "update_available");
        assert_eq!(out.current_version, "0.8.0");
        assert_eq!(out.latest_version.as_deref(), Some("0.9.0"));
        assert_eq!(
            out.release_url.as_deref(),
            Some("https://github.com/acme/ReadLadder/releases/tag/v0.9.0")
        );
        assert_eq!(out.notes.as_deref(), Some("修复若干问题\n新增自动更新"));
        assert!(out.message.is_none());
        let asset = out.asset.expect("asset should be selected");
        assert_eq!(asset.name, "ReadLadder_0.9.0_x64-setup.exe");
        assert_eq!(asset.url, "https://example.com/setup.exe");
        assert_eq!(asset.size, Some(1234));
        assert_eq!(asset.sha256.as_deref(), Some("ab".repeat(32).as_str()));
    }

    #[test]
    fn simple_manifest_feed_supports_version_and_alt_keys() {
        let sha = "cd".repeat(32);
        let feed = json!({
            "version": "v1.2.3",
            "notes": "简体 manifest 说明",
            "releaseUrl": "https://downloads.example.org/readladder/v1.2.3",
            "assets": [
                {
                    "name": "ReadLadder_1.2.3_x64-setup.exe",
                    "url": "https://downloads.example.org/readladder/ReadLadder_1.2.3_x64-setup.exe",
                    "size": 2048,
                    "sha256": sha.to_uppercase()
                },
                {
                    "name": "ReadLadder_1.2.3_x64-portable.exe",
                    "url": "https://downloads.example.org/readladder/portable.exe"
                }
            ]
        });
        let out = evaluate_release_feed(&feed, "0.8.0");
        assert_eq!(out.status, "update_available");
        assert_eq!(out.latest_version.as_deref(), Some("1.2.3"));
        assert_eq!(out.notes.as_deref(), Some("简体 manifest 说明"));
        assert_eq!(
            out.release_url.as_deref(),
            Some("https://downloads.example.org/readladder/v1.2.3")
        );
        let asset = out.asset.expect("asset should be selected");
        assert_eq!(asset.name, "ReadLadder_1.2.3_x64-setup.exe");
        assert!(asset.url.ends_with("/ReadLadder_1.2.3_x64-setup.exe"));
        assert_eq!(asset.sha256.as_deref(), Some(sha.as_str()));
        assert_eq!(asset.size, Some(2048));
    }

    #[test]
    fn asset_selection_prefers_setup_and_excludes_portable_and_non_exe() {
        let a = |name: &str, url: &str| UpdateAsset {
            name: name.to_string(),
            url: url.to_string(),
            size: None,
            sha256: None,
        };
        let assets = vec![
            a("ReadLadder_0.9.0_x64-portable.exe", "https://x/p.exe"),
            a("ReadLadder_0.9.0_x64.exe", "https://x/app.exe"),
            a(
                "ReadLadder_0.9.0_x64-setup.exe",
                "https://x/setup.exe",
            ),
            a("ReadLadder_0.9.0_x64-setup.exe.sig", "https://x/setup.sig"),
            a(
                "ReadLadder_0.9.0_x64-setup.exe.sha256",
                "https://x/setup.sha256",
            ),
            a("ReadLadder_0.9.0_x64.zip", "https://x/app.zip"),
        ];
        let picked = select_update_asset(&assets).expect("setup exe");
        assert_eq!(picked.name, "ReadLadder_0.9.0_x64-setup.exe");

        let no_setup = vec![
            a("ReadLadder_0.9.0_x64-portable.exe", "https://x/p.exe"),
            a("ReadLadder_0.9.0_x64.exe", "https://x/app.exe"),
        ];
        let picked = select_update_asset(&no_setup).expect("fallback exe");
        assert_eq!(picked.name, "ReadLadder_0.9.0_x64.exe");

        let only_portable = vec![a(
            "ReadLadder_0.9.0_x64-portable.exe",
            "https://x/p.exe",
        )];
        assert!(select_update_asset(&only_portable).is_none());
        assert!(select_update_asset(&[]).is_none());

        assert!(is_installer_asset_name("ReadLadder-SETUP.EXE"));
        assert!(!is_installer_asset_name("ReadLadder-portable.exe"));
        assert!(!is_installer_asset_name("ReadLadder_0.9.0_x64-setup.exe.sig"));
        assert!(!is_installer_asset_name("ReadLadder_0.9.0_x64-setup.exe.sha256"));
        assert!(!is_installer_asset_name("ReadLadder_0.9.0_x64.zip"));
        assert!(!is_installer_asset_name(".exe"));
    }

    #[test]
    fn missing_or_invalid_installer_reports_chinese_error() {
        // 版本更新但只有 portable → 没有可用安装包。
        let feed = json!({
            "tag_name": "v0.9.0",
            "assets": [{
                "name": "ReadLadder_0.9.0_x64-portable.exe",
                "browser_download_url": "https://example.com/portable.exe"
            }]
        });
        let out = evaluate_release_feed(&feed, "0.8.0");
        assert_eq!(out.status, "error");
        assert_eq!(out.message.as_deref(), Some("发布中没有可用的安装包。"));
        assert!(out.asset.is_none());
        assert!(out.latest_version.is_none());

        // 选中的安装包 URL 不是 http/https → 错误。
        let feed = json!({
            "tag_name": "v0.9.0",
            "assets": [{
                "name": "ReadLadder_0.9.0_x64-setup.exe",
                "browser_download_url": "ftp://example.com/setup.exe"
            }]
        });
        let out = evaluate_release_feed(&feed, "0.8.0");
        assert_eq!(out.status, "error");
        assert_eq!(out.message.as_deref(), Some("发布信息中的安装包地址无效。"));

        // 发布版本号格式非法 → 中文错误。
        let feed = json!({"tag_name": "release-0.9", "assets": []});
        let out = evaluate_release_feed(&feed, "0.8.0");
        assert_eq!(out.status, "error");
        assert!(out
            .message
            .as_deref()
            .unwrap_or("")
            .contains("版本号格式无效"));
    }

    #[test]
    fn up_to_date_feed_needs_no_asset() {
        let feed = json!({"tag_name": "v0.8.0", "assets": []});
        let out = evaluate_release_feed(&feed, "0.8.0");
        assert_eq!(out.status, "up_to_date");
        assert_eq!(out.latest_version.as_deref(), Some("0.8.0"));
        assert!(out.asset.is_none());
        assert!(out.message.is_none());

        // 当前版本更高 → up_to_date。
        let out = evaluate_release_feed(&feed, "0.9.1");
        assert_eq!(out.status, "up_to_date");
        assert_eq!(out.current_version, "0.9.1");

        // 无效的 releaseUrl 只是不带出，不导致失败。
        let feed = json!({
            "version": "0.8.0",
            "releaseUrl": "javascript:alert(1)",
            "assets": []
        });
        let out = evaluate_release_feed(&feed, "0.8.0");
        assert_eq!(out.status, "up_to_date");
        assert!(out.release_url.is_none());
    }

    #[test]
    fn feed_shape_errors_are_chinese() {
        let out = evaluate_release_feed(&json!({}), "0.8.0");
        assert_eq!(out.status, "error");
        assert_eq!(out.message.as_deref(), Some("发布信息缺少版本号。"));
        assert_eq!(out.current_version, "0.8.0");

        let out = evaluate_release_feed(&json!([]), "0.8.0");
        assert_eq!(out.status, "error");
        assert!(out
            .message
            .as_deref()
            .unwrap_or("")
            .contains("JSON 对象"));

        let out = evaluate_release_feed(&json!({"version": "0.9.0"}), "bad-version");
        assert_eq!(out.status, "error");
        assert!(out
            .message
            .as_deref()
            .unwrap_or("")
            .contains("当前版本号格式无效"));
    }

    #[test]
    fn feed_url_validation_rejects_bad_schemes() {
        for bad in [
            "",
            "   ",
            "ftp://example.com/latest.json",
            "file:///C:/latest.json",
            "javascript:alert(1)",
            "https://",
            "https:///latest.json",
            "https://exa mple.com/latest.json",
            "https://example.com/a\nb",
            "https://user:pass@example.com/latest.json",
            "example.com/latest.json",
        ] {
            assert!(validate_http_url(bad).is_err(), "should reject {bad:?}");
        }
        assert_eq!(
            validate_http_url(" https://api.github.com/repos/x/y/releases/latest ").unwrap(),
            "https://api.github.com/repos/x/y/releases/latest"
        );
        assert!(validate_http_url("http://127.0.0.1:8080/latest.json").is_ok());
        assert!(validate_http_url("https://example.com/path?q=1#frag").is_ok());
        assert!(validate_http_url("http://[::1]:8080/latest.json").is_ok());
    }

    #[test]
    fn installer_file_name_rejects_path_traversal_and_non_exe() {
        assert_eq!(
            safe_installer_file_name("ReadLadder_0.9.0_x64-setup.exe").unwrap(),
            "ReadLadder_0.9.0_x64-setup.exe"
        );
        assert_eq!(
            safe_installer_file_name("  ReadLadder-SETUP.EXE  ").unwrap(),
            "ReadLadder-SETUP.EXE"
        );
        for bad in [
            "",
            "   ",
            "evil",
            "evil.bat",
            "evil.exe.txt",
            "..\\evil.exe",
            "../evil.exe",
            "sub/evil.exe",
            "C:\\Windows\\evil.exe",
            "evil.exe:stream",
            "evil*.exe",
            "evil?.exe",
            "ev|il.exe",
            "evil\x00.exe",
            ".exe",
            "   .exe",
            "CON.exe",
            "NUL.exe",
            "..",
            "a..b.exe",
        ] {
            assert!(
                safe_installer_file_name(bad).is_err(),
                "should reject {bad:?}"
            );
        }
        let too_long = format!("{}.exe", "a".repeat(200));
        assert!(safe_installer_file_name(&too_long).is_err());
    }

    #[test]
    fn sha256_normalization_and_case_handling() {
        let h = "a".repeat(64);
        assert_eq!(normalize_sha256(&h), Some(h.clone()));
        assert_eq!(
            normalize_sha256(&format!("sha256:{}", h.to_uppercase())),
            Some(h.clone())
        );
        assert_eq!(
            normalize_sha256(&format!("  SHA256:{}  ", h.to_uppercase())),
            Some(h.clone())
        );
        assert_eq!(normalize_sha256("sha256:xyz"), None);
        assert_eq!(normalize_sha256(&"g".repeat(64)), None);
        assert_eq!(normalize_sha256(""), None);
        assert_eq!(normalize_sha256(&"a".repeat(63)), None);
    }

    #[test]
    fn stream_to_file_verifies_sha_and_size_limit() {
        let dir = temp_test_dir("stream");
        let payload = b"MZ\x90\x00installer-payload-".repeat(500);
        let good = sha_hex(&payload);

        let ok_path = dir.join("ok.exe");
        let written = stream_to_file(
            Cursor::new(payload.clone()),
            &ok_path,
            Some(&good),
            MAX_INSTALLER_BYTES,
        )
        .expect("correct sha should pass");
        assert_eq!(written, payload.len() as u64);
        assert_eq!(fs::read(&ok_path).unwrap(), payload);

        let bad_path = dir.join("bad.exe");
        let err = stream_to_file(
            Cursor::new(payload.clone()),
            &bad_path,
            Some(&"0".repeat(64)),
            MAX_INSTALLER_BYTES,
        )
        .unwrap_err();
        assert!(err.contains("SHA-256 不匹配"), "err={err}");
        assert!(!bad_path.exists(), "mismatched file must be deleted");

        let big_path = dir.join("big.exe");
        let err = stream_to_file(Cursor::new(payload.clone()), &big_path, None, 16).unwrap_err();
        assert!(err.contains("超过大小上限"), "err={err}");
        assert!(!big_path.exists(), "oversized file must be deleted");

        let no_verify = dir.join("noverify.exe");
        stream_to_file(Cursor::new(b"MZabc".to_vec()), &no_verify, None, MAX_INSTALLER_BYTES)
            .expect("no sha provided → only size check");
        assert_eq!(fs::read(&no_verify).unwrap(), b"MZabc");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn requests_deserialize_with_camel_case_and_defaults() {
        let req: CheckUpdateRequest = serde_json::from_value(json!({
            "feedUrl": "https://example.com/latest.json",
            "currentVersion": "0.8.0",
            "unknownField": 1
        }))
        .unwrap();
        assert_eq!(req.feed_url, "https://example.com/latest.json");
        assert_eq!(req.current_version.as_deref(), Some("0.8.0"));

        let req: CheckUpdateRequest =
            serde_json::from_value(json!({"feedUrl": "https://example.com/latest.json"})).unwrap();
        assert!(req.current_version.is_none());

        let inst: InstallUpdateRequest = serde_json::from_value(json!({
            "url": "https://example.com/a.exe",
            "fileName": "a.exe",
            "sha256": null,
            "launch": true
        }))
        .unwrap();
        assert!(inst.sha256.is_none());
        assert!(inst.launch);

        let inst: InstallUpdateRequest = serde_json::from_value(json!({
            "url": "https://example.com/a.exe",
            "fileName": "a.exe"
        }))
        .unwrap();
        assert!(!inst.launch);
        assert!(inst.sha256.is_none());
    }

    #[test]
    fn outcome_serialization_uses_camel_case_fields() {
        let feed = json!({
            "tag_name": "v0.9.0",
            "body": "说明",
            "assets": [{
                "name": "ReadLadder_0.9.0_x64-setup.exe",
                "browser_download_url": "https://example.com/setup.exe",
                "size": 100
            }]
        });
        let out = evaluate_release_feed(&feed, "0.8.0");
        let value = serde_json::to_value(&out).unwrap();
        assert_eq!(value["status"], "update_available");
        assert_eq!(value["currentVersion"], "0.8.0");
        assert_eq!(value["latestVersion"], "0.9.0");
        assert_eq!(value["notes"], "说明");
        assert_eq!(value["asset"]["name"], "ReadLadder_0.9.0_x64-setup.exe");
        assert_eq!(value["asset"]["url"], "https://example.com/setup.exe");
        assert_eq!(value["asset"]["size"], 100);
        assert!(value.get("releaseUrl").is_none());
        assert!(value.get("message").is_none());
        assert!(value["asset"].get("sha256").is_none());

        let err = check_error("0.8.0", "示例错误");
        let value = serde_json::to_value(&err).unwrap();
        assert_eq!(value["status"], "error");
        assert_eq!(value["currentVersion"], "0.8.0");
        assert_eq!(value["message"], "示例错误");
        assert!(value.get("asset").is_none());
        assert!(value.get("latestVersion").is_none());

        let downloaded = InstallUpdateOutcome {
            status: "downloaded".to_string(),
            path: Some("C:\\Temp\\ReadLadder-update\\a.exe".to_string()),
            message: None,
            launched: false,
        };
        let value = serde_json::to_value(&downloaded).unwrap();
        assert_eq!(value["status"], "downloaded");
        assert_eq!(value["path"], "C:\\Temp\\ReadLadder-update\\a.exe");
        assert_eq!(value["launched"], false);
        assert!(value.get("message").is_none());

        let launched = InstallUpdateOutcome {
            status: "launched".to_string(),
            path: Some("C:\\Temp\\ReadLadder-update\\a.exe".to_string()),
            message: None,
            launched: true,
        };
        let value = serde_json::to_value(&launched).unwrap();
        assert_eq!(value["status"], "launched");
        assert_eq!(value["launched"], true);
    }

    #[test]
    fn check_update_and_download_work_over_local_http() {
        // 1) check_update：本地 manifest。
        let manifest = json!({
            "version": "v0.9.1",
            "notes": "本地 HTTP 测试",
            "releaseUrl": "https://example.com/releases/v0.9.1",
            "assets": [{
                "name": "ReadLadder_0.9.1_x64-setup.exe",
                "url": "https://example.com/ReadLadder_0.9.1_x64-setup.exe",
                "size": 123,
                "sha256": "EF".repeat(32)
            }]
        })
        .to_string();
        let Some(base) = spawn_local_server(manifest.into_bytes()) else {
            eprintln!("loopback listener unavailable; skipping local HTTP test");
            return;
        };
        let out = check_update(&CheckUpdateRequest {
            feed_url: format!("{base}/latest.json"),
            current_version: Some("0.8.0".to_string()),
        });
        assert_eq!(out.status, "update_available", "outcome={out:?}");
        assert_eq!(out.latest_version.as_deref(), Some("0.9.1"));
        assert_eq!(
            out.asset.as_ref().map(|a| a.name.as_str()),
            Some("ReadLadder_0.9.1_x64-setup.exe")
        );
        assert_eq!(out.asset.as_ref().and_then(|a| a.sha256.as_deref()), Some("ef".repeat(32).as_str()));

        // 2) 下载：正确 sha → downloaded 文件内容完整。
        let payload = b"MZ\x90\x00local-http-installer-payload-".repeat(200);
        let payload_sha = sha_hex(&payload);
        let dir = temp_test_dir("http");
        let Some(base) = spawn_local_server(payload.clone()) else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };
        let file_name = "ReadLadder_0.9.1_x64-setup.exe";
        let req = InstallUpdateRequest {
            url: format!("{base}/{file_name}"),
            file_name: file_name.to_string(),
            sha256: Some(format!("sha256:{}", payload_sha.to_uppercase())),
            launch: false,
        };
        let path = download_installer_in(&dir, &req).expect("download with matching sha");
        assert_eq!(path, dir.join(file_name));
        assert_eq!(fs::read(&path).unwrap(), payload);
        assert!(!dir.join(format!("{file_name}.part")).exists());

        // 3) 下载：sha 不匹配 → 中文错误，且不留下文件。
        let Some(base) = spawn_local_server(payload.clone()) else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };
        let bad = InstallUpdateRequest {
            url: format!("{base}/{file_name}"),
            file_name: file_name.to_string(),
            sha256: Some("0".repeat(64)),
            launch: false,
        };
        let err = download_installer_in(&dir, &bad).unwrap_err();
        assert!(err.contains("SHA-256 不匹配"), "err={err}");
        assert!(!dir.join(file_name).exists(), "bad file must be deleted");
        assert!(!dir.join(format!("{file_name}.part")).exists());

        // 4) 非法请求在发网络前就失败（不连服务器）。
        let no_net = InstallUpdateRequest {
            url: "file:///C:/evil.exe".to_string(),
            file_name: "evil.exe".to_string(),
            sha256: None,
            launch: false,
        };
        let err = download_installer_in(&dir, &no_net).unwrap_err();
        assert!(err.contains("http:// 或 https://"), "err={err}");
        let _ = fs::remove_dir_all(&dir);
    }
}
