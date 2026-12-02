//! 应用自身更新检测。
//!
//! 只回答「远端有没有比我新的版本」，不下载、不安装：本项目分发的是绿色单 exe，
//! 由标题栏的提示把用户带到 Gitee 发行版页自行下载替换，不引入签名密钥与安装包。
//!
//! 数据源是仓库 master 分支根目录的 `version.json`（发版脚本自动改写）：
//! 走 HTTP 直接取文件，比 Gitee OpenAPI 更稳（无 token、无 60 次/小时限流）。

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// 版本清单地址。改仓库地址时同步改这里（前端不传 URL，避免变成任意请求工具）。
const MANIFEST_URL: &str = "https://gitee.com/jiyao9385/env-manager/raw/master/version.json";
/// 发行版列表页兜底地址：清单里没写 url 时用它
pub const RELEASES_URL: &str = "https://gitee.com/jiyao9385/env-manager/releases";
/// 允许探活的地址前缀：url 来自远端清单，不能让它把客户端变成任意请求器
const RELEASES_PREFIX: &str = "https://gitee.com/jiyao9385/env-manager/releases";
const TIMEOUT: Duration = Duration::from_secs(8);
/// 探活请求比拉清单更短：只为确认页面在不在，不该让用户等
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);

/// 最新版本清单（version.json 的结构）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateManifest {
    /// 语义化版本，如 "0.2.0"（兼容带 v 前缀的写法）
    pub version: String,
    /// 内部版本号，单调递增；semver 相同时用它判断是否为更新的构建
    #[serde(default)]
    pub build: u32,
    /// 更新说明，纯文本，多行用 \n
    #[serde(default)]
    pub notes: String,
    /// 发行页地址
    #[serde(default)]
    pub url: String,
    /// 发布日期 YYYY-MM-DD
    #[serde(default, rename = "releasedAt")]
    pub released_at: String,
}

fn fetch(url: &str) -> Result<String, String> {
    let agent: ureq::Agent = ureq::config::Config::builder()
        .timeout_global(Some(TIMEOUT))
        .build()
        .new_agent();
    let mut res = agent
        .get(url)
        .call()
        .map_err(|e| format!("请求 {url} 失败: {e}"))?;
    res.body_mut()
        .read_to_string()
        .map_err(|e| format!("读取 {url} 响应失败: {e}"))
}

/// 拉取并校验最新版本清单（阻塞，供 spawn_blocking 调用）
pub fn latest() -> Result<UpdateManifest, String> {
    // 带时间戳只为避开中间的透明代理缓存；实测绕不过 Gitee 自身的
    // raw 内容缓存（约 30–60 秒），刚发完版立刻检查仍可能拿到旧清单。
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let body = fetch(&format!("{MANIFEST_URL}?t={stamp}"))?;

    let mut manifest: UpdateManifest =
        serde_json::from_str(&body).map_err(|e| format!("版本清单格式错误: {e}"))?;
    manifest.version = manifest
        .version
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    if manifest.version.is_empty() {
        return Err("版本清单缺少 version 字段".to_string());
    }
    if manifest.url.trim().is_empty() {
        manifest.url = RELEASES_URL.to_string();
    }
    Ok(manifest)
}

/// 前端用：拉取最新版本清单。失败时前端静默降级，不打扰用户。
#[tauri::command]
pub async fn app_update_manifest() -> Result<UpdateManifest, String> {
    tauri::async_runtime::spawn_blocking(latest)
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?
}

/// 探测发行版页是否还在。
///
/// 为什么需要：清单（version.json）是唯一公告源，但发行版可以被单独删掉。那种情况下
/// 客户端仍会提示「可升级」，点开却是 404。Gitee 对已删除/不存在的 tag 页返回 404
/// （先 302 到 archive 再 404），存在则 200，所以一次 GET 就能判定。
///
/// 返回 Ok(false) = 页面不存在（版本已被撤回）；Err = 探测本身失败（网络问题，调用方按未知处理）。
fn probe(url: &str) -> Result<bool, String> {
    if !url.starts_with(RELEASES_PREFIX) {
        return Err(format!("拒绝探测非本仓库发行版地址: {url}"));
    }
    let agent: ureq::Agent = ureq::config::Config::builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .build()
        .new_agent();
    match agent.get(url).call() {
        Ok(_) => Ok(true),
        Err(ureq::Error::StatusCode(code)) if code == 404 || code == 410 => Ok(false),
        // 403/429 等是「存在但被限流/拒绝」，不该当成撤回
        Err(ureq::Error::StatusCode(_)) => Ok(true),
        Err(e) => Err(format!("探测 {url} 失败: {e}")),
    }
}

#[tauri::command]
pub async fn app_update_probe(url: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || probe(&url))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?
}

/// 本机版本信息：版本号取自 tauri.conf.json（随包生效），
/// build 取自编译期注入的 package.json 字段。
#[derive(Debug, Clone, Serialize)]
pub struct AppVersion {
    pub version: String,
    pub build: u32,
}

#[tauri::command]
pub fn app_version(app: tauri::AppHandle) -> AppVersion {
    let build = env!("APP_BUILD").parse::<u32>().unwrap_or(0);
    AppVersion {
        version: app.package_info().version.to_string(),
        build,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_manifest_and_normalizes_url() {
        let text = r#"{"version":"v0.2.3","build":7,"notes":"a\nb"}"#;
        let mut m: UpdateManifest = serde_json::from_str(text).unwrap();
        m.version = m.version.trim_start_matches(['v', 'V']).to_string();
        assert_eq!(m.version, "0.2.3");
        assert_eq!(m.build, 7);
        assert_eq!(m.notes, "a\nb");
        assert!(m.url.is_empty(), "缺省 url 应保持空，由调用方兜底");
    }

    #[test]
    fn embedded_build_is_a_number() {
        // build.rs 注入失败时会退化成 0，单独跑测试能尽早发现
        assert!(env!("APP_BUILD").parse::<u32>().is_ok());
    }
}
