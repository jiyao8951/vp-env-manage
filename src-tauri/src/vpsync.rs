//! Vite+ 依赖同步：把项目 package.json 中的 `vite-plus` 与 `vite`（core 别名）
//! 以及 `overrides.vite` 更新到指定 vite-plus 版本及其配套 core 版本。
//!
//! vp 与 core 的配对关系来自权威来源：npm registry 中 vite-plus 每个版本
//! manifest 的 `dependencies.vite`（`npm:@voidzero-dev/vite-plus-core@X`）。
//! vp CLI 没有对应的查询命令，因此这里用轻量 HTTP 客户端直连 registry；
//! 数据源复用设置页的镜像配置，官方 registry 始终作为兜底。

use crate::config::RemoteSources;
use crate::pin;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const CORE_PACKAGE: &str = "@voidzero-dev/vite-plus-core";
const OFFICIAL_REGISTRY: &str = "https://registry.npmjs.org";
/// 单个 registry 请求超时；整体拉取预算见 FETCH_BUDGET
const FETCH_TIMEOUT: Duration = Duration::from_secs(12);
/// 并行拉取的总预算：先到先得，超过预算后不再等待慢源
const FETCH_BUDGET: Duration = Duration::from_secs(15);

/* ------------------------------------------------------------ 数据结构 */

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct VpPlusVersion {
    pub version: String,
    /// 该 vite-plus 版本配套的 core 版本（manifest 中的 npm 别名）；老版本可能没有
    pub core: Option<String>,
    pub time: Option<String>,
    pub prerelease: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct VpPlusVersions {
    pub versions: Vec<VpPlusVersion>,
    pub source: String,
    pub source_label: String,
}

/// 项目 package.json 中 vite-plus 相关依赖的现状
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct VpPlusState {
    pub manifest: String,
    /// devDependencies / dependencies 里是否有 vite-plus
    pub has_vite_plus: bool,
    pub vite_plus_slot: Option<String>,
    pub vite_plus_value: Option<String>,
    pub vite_slot: Option<String>,
    pub vite_value: Option<String>,
    pub overrides_vite: Option<String>,
    /// 从 vite / overrides.vite 别名解析出的当前 core 版本
    pub core_version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VpSyncResult {
    pub summary: String,
    pub core: String,
    pub backup_dir: Option<String>,
}

/* ------------------------------------------------------------ HTTP 拉取 */

fn http_get(url: &str) -> Result<String, String> {
    let agent: ureq::Agent = ureq::config::Config::builder()
        .timeout_global(Some(FETCH_TIMEOUT))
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

/// 参与竞速的 registry 源：设置页启用的镜像在前，官方源固定兜底
fn registry_sources(cfg: &RemoteSources) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    for source in crate::vp::remote_sources(cfg) {
        if let Some(registry) = &source.npm_registry {
            out.push((source.id, registry.clone(), source.label));
        }
    }
    out.push((
        "official".to_string(),
        OFFICIAL_REGISTRY.to_string(),
        "官方源".to_string(),
    ));
    out
}

/// 解析 registry 完整元数据 → 版本列表（含 core 映射），按 semver 降序
fn parse_versions(text: &str) -> Result<Vec<VpPlusVersion>, String> {
    let json: Value =
        serde_json::from_str(text).map_err(|e| format!("响应不是有效 JSON: {e}"))?;
    let versions = json
        .get("versions")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "响应缺少 versions 对象".to_string())?;
    let times = json.get("time").and_then(|v| v.as_object());
    let mut out: Vec<VpPlusVersion> = Vec::new();
    for (version, manifest) in versions {
        let core = manifest
            .pointer("/dependencies/vite")
            .and_then(|v| v.as_str())
            .and_then(pin::parse_npm_alias)
            .and_then(|(name, v)| (name == CORE_PACKAGE).then_some(v));
        out.push(VpPlusVersion {
            version: version.clone(),
            core,
            time: times
                .and_then(|t| t.get(version))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            prerelease: version.contains('-'),
        });
    }
    if out.is_empty() {
        return Err("versions 为空".to_string());
    }
    // 语义化排序：新版本在前；解析失败的老版本排最后
    out.sort_by(|a, b| {
        let ka = semver::Version::parse(&a.version).ok();
        let kb = semver::Version::parse(&b.version).ok();
        match (ka, kb) {
            (Some(x), Some(y)) => y.cmp(&x),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        }
    });
    Ok(out)
}

/// 并行请求所有启用的 registry 源，预算内先到先得，取版本列表最新的结果
pub fn fetch_versions(cfg: &RemoteSources) -> Result<VpPlusVersions, String> {
    let sources = registry_sources(cfg);
    let (tx, rx) = mpsc::channel();
    for (id, base, label) in sources.iter().cloned() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let result = http_get(&format!("{base}/vite-plus")).and_then(|t| parse_versions(&t));
            let _ = tx.send((id, label, result));
        });
    }
    drop(tx);

    let deadline = Instant::now() + FETCH_BUDGET;
    let mut pending = sources.len();
    let mut parsed: Vec<(String, String, Vec<VpPlusVersion>)> = Vec::new();
    let mut failures: Vec<(String, String)> = Vec::new();
    while pending > 0 {
        let Some(remain) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        let Ok((id, label, result)) = rx.recv_timeout(remain) else {
            break;
        };
        pending -= 1;
        match result {
            Ok(versions) => parsed.push((id, label, versions)),
            Err(err) => failures.push((id, err)),
        }
    }

    let Some((id, label, versions)) = parsed.into_iter().max_by_key(|(_, _, versions)| {
        // 以列表里最新的语义化版本判断新鲜度，镜像滞后时自然落选
        versions
            .iter()
            .find_map(|v| semver::Version::parse(&v.version).ok())
    }) else {
        let detail = if failures.is_empty() {
            "所有数据源均超时".to_string()
        } else {
            failures
                .iter()
                .map(|(id, err)| format!("{id}: {err}"))
                .collect::<Vec<_>>()
                .join("；")
        };
        return Err(format!("获取 vite-plus 版本列表失败（{detail}）"));
    };
    Ok(VpPlusVersions {
        versions,
        source: id,
        source_label: label,
    })
}

/// 兜底查询「最新版本」的总预算：只取一个版本号，正常 1s 内返回；
/// 压到 8s 是为了不把 `vp upgrade --check` 已经等过的 60s 再叠满 15s
const LATEST_BUDGET: Duration = Duration::from_secs(8);

/// 轻量查询 vite-plus 的最新版本号（npm dist-tags），用于「检查更新」的第二通道。
///
/// 与 `fetch_versions` 的区别：不拉全量 manifest、不解析 core 映射，只取一个版本号，
/// 请求量小、可频繁调用。优先 `/vite-plus/latest`（单版本 manifest），镜像不支持该路径时
/// 回退到 `/vite-plus` 的 `dist-tags.latest`。并行请求各源并取语义最大者，镜像滞后自然落选。
pub fn fetch_latest(cfg: &RemoteSources) -> Result<(String, String), String> {
    let sources = registry_sources(cfg);
    let (tx, rx) = mpsc::channel();
    for (id, base, label) in sources.iter().cloned() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let result = fetch_latest_one(&base);
            let _ = tx.send((id, label, result));
        });
    }
    drop(tx);

    let deadline = Instant::now() + LATEST_BUDGET;
    let mut pending = sources.len();
    let mut candidates: Vec<(String, String, semver::Version)> = Vec::new();
    let mut failures: Vec<String> = Vec::new();
    while pending > 0 {
        let Some(remain) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        let Ok((id, label, result)) = rx.recv_timeout(remain) else {
            break;
        };
        pending -= 1;
        match result {
            Ok(version) => match semver::Version::parse(&version) {
                Ok(parsed) => candidates.push((label, version, parsed)),
                Err(e) => failures.push(format!("{id}: 版本 {version} 不是有效 semver: {e}")),
            },
            Err(err) => failures.push(format!("{id}: {err}")),
        }
    }

    candidates.sort_by(|a, b| b.2.cmp(&a.2));
    candidates
        .into_iter()
        .next()
        .map(|(label, version, _)| (version, label))
        .ok_or_else(|| {
            let detail = if failures.is_empty() {
                "所有数据源均超时".to_string()
            } else {
                failures.join("；")
            };
            format!("获取 vite-plus 最新版本失败（{detail}）")
        })
}

fn fetch_latest_one(base: &str) -> Result<String, String> {
    if let Ok(text) = http_get(&format!("{base}/vite-plus/latest")) {
        if let Ok(json) = serde_json::from_str::<Value>(&text) {
            if let Some(version) = json.get("version").and_then(|v| v.as_str()) {
                return Ok(version.to_string());
            }
        }
    }
    let text = http_get(&format!("{base}/vite-plus"))?;
    let json: Value = serde_json::from_str(&text).map_err(|e| format!("响应不是有效 JSON: {e}"))?;
    json.pointer("/dist-tags/latest")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "响应缺少 dist-tags.latest".to_string())
}

/// 取指定 vite-plus 版本 manifest 中声明的配套 core 版本；依次尝试各源
fn fetch_core_for(version: &str, cfg: &RemoteSources) -> Result<(String, String), String> {
    semver::Version::parse(version).map_err(|e| format!("目标版本 {version} 不是有效 semver: {e}"))?;
    let mut last_error = String::new();
    for (id, base, label) in registry_sources(cfg) {
        match http_get(&format!("{base}/vite-plus/{version}")) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(json) => {
                    if let Some((name, core)) = json
                        .pointer("/dependencies/vite")
                        .and_then(|v| v.as_str())
                        .and_then(pin::parse_npm_alias)
                    {
                        if name == CORE_PACKAGE {
                            return Ok((core, label));
                        }
                    }
                    last_error =
                        format!("{id}: vite-plus@{version} 未声明 {CORE_PACKAGE} 别名");
                }
                Err(e) => last_error = format!("{id}: 响应解析失败: {e}"),
            },
            Err(e) => last_error = format!("{id}: {e}"),
        }
    }
    Err(format!(
        "无法获取 vite-plus@{version} 的配套 core 版本（{last_error}）"
    ))
}

/* ------------------------------------------------------------ 读写项目 */

fn dep_slot(json: &Value, key: &str) -> Option<(String, String)> {
    for section in ["devDependencies", "dependencies"] {
        if let Some(value) = json.get(section).and_then(|s| s.get(key)).and_then(|v| v.as_str())
        {
            return Some((section.to_string(), value.to_string()));
        }
    }
    None
}

/// 读取项目（workspace 根）package.json 中 vite-plus 相关依赖的现状
pub fn read_state(cwd: &Path) -> Result<VpPlusState, String> {
    let manifest = pin::workspace_manifest(cwd);
    if !manifest.is_file() {
        return Err("当前项目及上层目录未找到 package.json。".to_string());
    }
    let text = fs_err(&manifest)?;
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("{} 解析失败: {e}", pin::norm(&manifest)))?;
    if !json.is_object() {
        return Err(format!("{} 不是 JSON 对象。", pin::norm(&manifest)));
    }
    let vite_plus = dep_slot(&json, "vite-plus");
    let vite = dep_slot(&json, "vite");
    let overrides_vite = json
        .pointer("/overrides/vite")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    // 当前 core 版本：优先取 vite 依赖的别名，其次 overrides.vite
    let core_version = [vite.as_ref().map(|(_, v)| v.clone()), overrides_vite.clone()]
        .into_iter()
        .flatten()
        .find_map(|spec| {
            pin::parse_npm_alias(&spec)
                .and_then(|(name, v)| (name == CORE_PACKAGE).then_some(v))
        });
    Ok(VpPlusState {
        manifest: pin::norm(&manifest),
        has_vite_plus: vite_plus.is_some(),
        vite_plus_slot: vite_plus.as_ref().map(|(s, _)| s.clone()),
        vite_plus_value: vite_plus.as_ref().map(|(_, v)| v.clone()),
        vite_slot: vite.as_ref().map(|(s, _)| s.clone()),
        vite_value: vite.as_ref().map(|(_, v)| v.clone()),
        overrides_vite,
        core_version,
    })
}

fn fs_err(path: &Path) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", pin::norm(path)))
}

/// 把项目同步到目标 vite-plus 版本：更新已存在的 `vite-plus`、`vite`、`overrides.vite`
/// 三类键，其它依赖一律不动。写前备份，保持缩进 / 换行 / 键序。
pub fn apply(
    cwd: &Path,
    version: &str,
    app_data: &Path,
    cfg: &RemoteSources,
) -> Result<VpSyncResult, String> {
    let manifest = pin::workspace_manifest(cwd);
    if !manifest.is_file() {
        return Err("当前项目及上层目录未找到 package.json。".to_string());
    }
    let text = fs_err(&manifest)?;
    let mut json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("{} 解析失败: {e}", pin::norm(&manifest)))?;
    if !json.is_object() {
        return Err(format!("{} 不是 JSON 对象。", pin::norm(&manifest)));
    }

    // 快速预检（联网前）：没有任何可同步目标时直接报错，不发起 registry 请求
    if !has_sync_target(&json) {
        return Err(NO_TARGET_HINT.to_string());
    }

    let (core, source_label) = fetch_core_for(version, cfg)?;
    let (edits, notes) = collect_sync_edits(&mut json, version, &core)?;

    if edits.is_empty() {
        let mut summary = format!(
            "已是目标版本（vite-plus {version} · {CORE_PACKAGE}@{core}），无需变更。"
        );
        for note in notes {
            summary.push_str(&format!("\n\n{note}"));
        }
        return Ok(VpSyncResult {
            summary,
            core,
            backup_dir: None,
        });
    }

    // 写前备份（复用 pin 的备份目录结构）
    let backup = pin::backup(&[pin::norm(&manifest)], app_data)?;
    pin::write_manifest(&manifest, &text, &json)?;

    let lines = edits
        .iter()
        .map(|(slot, before, after)| format!("{slot}: {before} → {after}"))
        .collect::<Vec<_>>()
        .join("\n");
    let mut summary = format!(
        "已同步 vite-plus 到 {version}（{CORE_PACKAGE}@{core}，数据源：{source_label}）：\n{lines}\n\n请执行「安装项目依赖」使新版本生效。",
    );
    for note in notes {
        summary.push_str(&format!("\n\n{note}"));
    }
    Ok(VpSyncResult {
        summary,
        core,
        backup_dir: Some(backup.dir),
    })
}

const NO_TARGET_HINT: &str = "package.json 未声明 vite-plus，vite / overrides.vite 也未使用 @voidzero-dev/vite-plus-core 别名；该项目尚未接入 vite-plus，请先用「接入 vite-plus」执行 vp migrate。";

/// spec 是否已是 @voidzero-dev/vite-plus-core 的 npm 别名；是则返回其 core 版本
fn core_alias_version(spec: &str) -> Option<String> {
    pin::parse_npm_alias(spec)
        .and_then(|(name, v)| (name == CORE_PACKAGE).then_some(v))
}

/// 是否存在可同步目标：vite-plus 依赖，或 vite / overrides.vite 已是 core 别名。
/// 标准 Vite 项目（`vite: "^6.0.0"`）不算目标——同步绝不把标准 vite 依赖改写为别名
fn has_sync_target(json: &Value) -> bool {
    if dep_slot(json, "vite-plus").is_some() {
        return true;
    }
    if let Some((_, value)) = dep_slot(json, "vite") {
        if core_alias_version(&value).is_some() {
            return true;
        }
    }
    json.pointer("/overrides/vite")
        .and_then(|v| v.as_str())
        .and_then(core_alias_version)
        .is_some()
}

/// 收集同步编辑（纯函数，便于无网络单测）。规则：
/// - `vite-plus` 键：devDependencies / dependencies 中已存在才更新为精确目标版本；
/// - `vite` / `overrides.vite`：仅当当前值本身已是 core 别名（vp 项目写法）才更新，
///   标准 Vite 依赖原样保留并记入 notes；
/// - 不新建任何键，不触碰其它依赖。
fn collect_sync_edits(
    json: &mut Value,
    version: &str,
    core: &str,
) -> Result<(Vec<(String, String, String)>, Vec<String>), String> {
    let alias = format!("npm:{CORE_PACKAGE}@{core}");
    let mut edits: Vec<(String, String, String)> = Vec::new();
    let mut notes: Vec<String> = Vec::new();
    let mut has_target = false;

    for section in ["devDependencies", "dependencies"] {
        if let Some(old) = json
            .get(section)
            .and_then(|s| s.get("vite-plus"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
        {
            has_target = true;
            if old.trim() != version {
                json[section]["vite-plus"] = serde_json::json!(version);
                edits.push((
                    format!("{section}.vite-plus"),
                    old.trim().to_string(),
                    version.to_string(),
                ));
            }
        }
        if let Some(old) = json
            .get(section)
            .and_then(|s| s.get("vite"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
        {
            if core_alias_version(&old).is_some() {
                has_target = true;
                if old.trim() != alias {
                    json[section]["vite"] = serde_json::json!(alias);
                    edits.push((format!("{section}.vite"), old.trim().to_string(), alias.clone()));
                }
            } else {
                notes.push(format!(
                    "{section}.vite = {} 是标准 Vite 依赖（未使用 core 别名），未改写。",
                    old.trim()
                ));
            }
        }
    }
    if let Some(old) = json
        .pointer("/overrides/vite")
        .and_then(|v| v.as_str())
        .map(str::to_string)
    {
        if core_alias_version(&old).is_some() {
            has_target = true;
            if old.trim() != alias {
                json["overrides"]["vite"] = serde_json::json!(alias);
                edits.push(("overrides.vite".to_string(), old.trim().to_string(), alias.clone()));
            }
        } else {
            notes.push(format!(
                "overrides.vite = {} 未使用 core 别名，未改写。",
                old.trim()
            ));
        }
    }

    if !has_target {
        return Err(NO_TARGET_HINT.to_string());
    }
    Ok((edits, notes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_registry_metadata_with_core_mapping() {
        let text = r#"{
            "name": "vite-plus",
            "versions": {
              "1.7.0": { "dependencies": { "vite": "npm:@voidzero-dev/vite-plus-core@8.3.8000" } },
              "1.8.0": { "dependencies": { "vite": "npm:@voidzero-dev/vite-plus-core@8.3.8001" } },
              "1.8.1-beta.1": { "dependencies": { "vite": "^6.0.0" } },
              "0.9.0": {}
            },
            "time": { "1.8.0": "2026-11-01T00:00:00.000Z" }
        }"#;
        let versions = parse_versions(text).unwrap();
        assert_eq!(versions[0].version, "1.8.1-beta.1");
        assert_eq!(versions[0].core, None);
        assert!(versions[0].prerelease);
        assert_eq!(versions[1].version, "1.8.0");
        assert_eq!(versions[1].core.as_deref(), Some("8.3.8001"));
        assert_eq!(versions[1].time.as_deref(), Some("2026-11-01T00:00:00.000Z"));
        assert_eq!(versions[2].version, "1.7.0");
        assert_eq!(versions[2].core.as_deref(), Some("8.3.8000"));
        assert_eq!(versions[3].version, "0.9.0");
        assert_eq!(versions[3].core, None);
    }

    #[test]
    fn parses_registry_metadata_rejects_invalid_payload() {
        assert!(parse_versions("{}").is_err());
        assert!(parse_versions("not json").is_err());
        assert!(parse_versions(r#"{"versions":{}}"#).is_err());
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "envmanager-vpsync-test-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn read_state_reports_current_dependencies() {
        let dir = temp_dir("state");
        std::fs::write(
            dir.join("package.json"),
            concat!(
                "{\n",
                "  \"devDependencies\": {\n",
                "    \"vite-plus\": \"1.7.0\",\n",
                "    \"vite\": \"npm:@voidzero-dev/vite-plus-core@8.3.8000\",\n",
                "    \"typescript\": \"npm:typescript-native-bridge@latest\"\n",
                "  },\n",
                "  \"overrides\": {\n",
                "    \"vite\": \"npm:@voidzero-dev/vite-plus-core@8.3.8000\",\n",
                "    \"typescript\": \"$typescript\"\n",
                "  }\n",
                "}\n"
            ),
        )
        .unwrap();
        let state = read_state(&dir).unwrap();
        assert!(state.has_vite_plus);
        assert_eq!(state.vite_plus_slot.as_deref(), Some("devDependencies"));
        assert_eq!(state.vite_plus_value.as_deref(), Some("1.7.0"));
        assert_eq!(state.core_version.as_deref(), Some("8.3.8000"));
        assert!(state.manifest.ends_with("package.json"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_state_without_manifest_fails() {
        let dir = temp_dir("state-missing");
        let err = read_state(&dir).unwrap_err();
        assert!(err.contains("package.json"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_refuses_non_vp_project_with_standard_vite() {
        // 场景：目标项目还没切换到 vp —— 标准 vite 依赖绝不能被改写为 core 别名
        let mut json: Value = serde_json::from_str(
            r#"{"devDependencies":{"vite":"^6.0.0","vue":"^3.5.0"},"overrides":{"vite":"^6.0.0"}}"#,
        )
        .unwrap();
        assert!(!has_sync_target(&json));
        let result = collect_sync_edits(&mut json, "1.8.0", "8.3.8001");
        assert!(result.is_err());
        // 未发生任何改写
        assert_eq!(json.pointer("/devDependencies/vite").unwrap(), "^6.0.0");
        assert_eq!(json.pointer("/overrides/vite").unwrap(), "^6.0.0");
    }

    #[test]
    fn sync_updates_vp_project_all_three_keys() {
        let mut json: Value = serde_json::from_str(
            r#"{"devDependencies":{"vite-plus":"1.7.0","vite":"npm:@voidzero-dev/vite-plus-core@8.3.8000"},"overrides":{"vite":"npm:@voidzero-dev/vite-plus-core@8.3.8000","typescript":"$typescript"}}"#,
        )
        .unwrap();
        let (edits, notes) = collect_sync_edits(&mut json, "1.8.0", "8.3.8001").unwrap();
        assert!(notes.is_empty());
        let slots: Vec<&str> = edits.iter().map(|(s, _, _)| s.as_str()).collect();
        assert_eq!(slots, vec!["devDependencies.vite-plus", "devDependencies.vite", "overrides.vite"]);
        // 其它依赖不动
        assert_eq!(json.pointer("/overrides/typescript").unwrap(), "$typescript");
        assert_eq!(
            json.pointer("/devDependencies/vite").unwrap(),
            "npm:@voidzero-dev/vite-plus-core@8.3.8001"
        );
    }

    #[test]
    fn sync_keeps_standard_vite_when_only_vite_plus_declared() {
        // 场景：声明了 vite-plus 但 vite 是标准依赖（半接入状态）——只同步 vite-plus
        let mut json: Value = serde_json::from_str(
            r#"{"devDependencies":{"vite-plus":"1.7.0","vite":"^7.0.0"}}"#,
        )
        .unwrap();
        let (edits, notes) = collect_sync_edits(&mut json, "1.8.0", "8.3.8001").unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].0, "devDependencies.vite-plus");
        assert_eq!(json.pointer("/devDependencies/vite").unwrap(), "^7.0.0");
        assert!(notes.iter().any(|n| n.contains("标准 Vite 依赖")));
    }

    #[test]
    fn sync_is_idempotent_when_already_on_target() {
        let mut json: Value = serde_json::from_str(
            r#"{"devDependencies":{"vite-plus":"1.8.0","vite":"npm:@voidzero-dev/vite-plus-core@8.3.8001"},"overrides":{"vite":"npm:@voidzero-dev/vite-plus-core@8.3.8001"}}"#,
        )
        .unwrap();
        let (edits, notes) = collect_sync_edits(&mut json, "1.8.0", "8.3.8001").unwrap();
        assert!(edits.is_empty());
        assert!(notes.is_empty());
    }

    #[test]
    fn sync_supports_alias_only_project_without_vite_plus() {
        // 只有 core 别名、没有 vite-plus 依赖的项目也可以同步别名版本
        let mut json: Value = serde_json::from_str(
            r#"{"devDependencies":{"vite":"npm:@voidzero-dev/vite-plus-core@8.3.8000"}}"#,
        )
        .unwrap();
        assert!(has_sync_target(&json));
        let (edits, _) = collect_sync_edits(&mut json, "1.8.0", "8.3.8001").unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].0, "devDependencies.vite");
    }

    /// 联网测试：真实请求 registry，验证版本列表与 core 映射可用（平时 ignore）
    #[test]
    #[ignore = "联网测试：真实请求 npm registry"]
    fn fetches_real_versions_with_core_mapping() {
        let cfg: RemoteSources = serde_json::from_value(serde_json::json!({})).unwrap();
        let result = fetch_versions(&cfg).unwrap();
        assert!(!result.versions.is_empty());
        let latest = result
            .versions
            .iter()
            .find(|v| !v.prerelease && v.core.is_some())
            .expect("最新正式版本应带 core 映射");
        println!(
            "source={} latest={} core={:?}",
            result.source, latest.version, latest.core
        );
        // 1.7.0 起的版本都应通过 npm 别名声明配套 core
        assert!(latest.core.is_some());
    }
}
