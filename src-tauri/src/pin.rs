//! 项目版本固定（pin）的只读解析、变更预览与备份。
//!
//! vp 支持的 pin 来源比 GUI 里展示的多：`.node-version`、`.nvmrc`、
//! `.nvmcp`，以及根 `package.json` 里的 `engines` / `volta` /
//! `packageManager` / `devEngines`。这里只读文件、不调用 vp，也不修改任何内容。

use serde::Serialize;
use semver::{Version, VersionReq};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 向上扫描的最大层数（避免在异常目录结构里走太深）
const MAX_DEPTH: usize = 10;

const NODE_FILES: &[&str] = &[".nvmcp", ".node-version", ".nvmrc"];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PinEntry {
    pub path: String,
    pub dir: String,
    pub file: String,
    /// `node-version` / `nvmrc` / `package.json · engines.node` …
    pub kind: String,
    /// `node` / `npm` / `pnpm` / `yarn` / `bun`
    pub key: String,
    pub raw: String,
    pub value: String,
    /// 0 = 当前目录，1 = 一级上层
    pub depth: usize,
    /// 同一 key 最近的那一条
    pub effective: bool,
    /// 被哪条更近的 pin 覆盖
    pub shadowed_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PinConflict {
    pub key: String,
    pub dir: String,
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PinReport {
    pub cwd: String,
    /// 扫描到的最上层目录
    pub root: String,
    pub entries: Vec<PinEntry>,
    pub conflicts: Vec<PinConflict>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PinChange {
    pub path: String,
    pub file: String,
    pub kind: String,
    /// create / update / remove / unchanged
    pub action: String,
    pub key: String,
    pub before: Option<String>,
    pub after: Option<String>,
    /// 预览为本地推断，实际写入以 `vp env pin` 输出为准
    pub predicted: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PinBackup {
    pub dir: String,
    pub files: Vec<String>,
}

pub fn norm(p: &Path) -> String {
    p.to_string_lossy().replace('/', "\\")
}

fn lower(p: &str) -> String {
    p.replace('/', "\\").to_lowercase()
}

/// 文件优先级：同一目录里更“专门”的 pin 文件优先
fn rank(file: &str) -> u8 {
    match file {
        ".nvmcp" => 0,
        ".node-version" => 1,
        ".nvmrc" => 2,
        _ => 3,
    }
}

fn key_name(raw: &str) -> String {
    raw.trim().to_lowercase()
}

/// pin 值的版本语义：具体版本、范围约束、或无法解析的字面量（lts / latest 等）
enum VersionSpec<'a> {
    Exact(Version),
    Range(&'a str),
    Other(&'a str),
}

/// `engines` 字段按 npm 语义始终是范围约束，即使写成 `24`（等价 `^24`）；
/// `devEngines` 同样遵循 npm semver，只有三段式（`26.13.0`）才是具体版本，
/// `24` / `24.5` 都是范围；`.nvmrc` / `.node-version` / `volta` 按具体版本处理。
fn version_spec(entry: &PinEntry) -> VersionSpec<'_> {
    if entry.kind.starts_with("package.json · engines.") {
        return VersionSpec::Range(&entry.value);
    }
    if entry.kind.starts_with("package.json · devEngines.")
        && !is_full_version(&entry.value)
        && parse_exact_version(&entry.value).is_some()
    {
        return VersionSpec::Range(&entry.value);
    }
    match parse_exact_version(&entry.value) {
        Some(v) => VersionSpec::Exact(v),
        None if looks_like_range(&entry.value) => VersionSpec::Range(&entry.value),
        None => VersionSpec::Other(&entry.value),
    }
}

/// 解析 `26.13.0` / `26.13` / `26` 这类具体版本；范围写法返回 None
fn parse_exact_version(value: &str) -> Option<Version> {
    let text = value.trim().trim_start_matches('v');
    if text.is_empty() || !text.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    let parts: Vec<&str> = text.split('.').collect();
    if parts.len() > 3 || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let mut nums = [0u64; 3];
    for (i, part) in parts.iter().enumerate() {
        nums[i] = part.parse().ok()?;
    }
    Some(Version::new(nums[0], nums[1], nums[2]))
}

fn looks_like_range(value: &str) -> bool {
    value
        .chars()
        .any(|c| matches!(c, '<' | '>' | '=' | '^' | '~' | '*' | 'x' | 'X' | '|'))
        || value.split_whitespace().count() > 1
}

/// 是否三段式完整版本（`26.13.0`）；`24` / `24.5` 在 npm semver 里是范围
fn is_full_version(value: &str) -> bool {
    let text = value.trim().trim_start_matches('v');
    let parts: Vec<&str> = text.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

/// `engines` / `devEngines` 里的值是否是合法的 semver 版本或范围。
/// Vite+ 1.8.0 起 `devEngines.runtime.version` 不再接受 `lts` / `latest` 这类别名。
fn is_semver_spec(value: &str) -> bool {
    if parse_exact_version(value).is_some() {
        return true;
    }
    if let Some(normalized) = normalize_npm_range(value) {
        if VersionReq::parse(&normalized).is_ok() {
            return true;
        }
    }
    // 连字符区间等我们解析不了的写法：只要含数字就可能是合法范围，避免误报
    value.chars().any(|c| c.is_ascii_digit())
}

/// 把 npm 风格的范围（空格分隔比较符、`||`、`1.x`）转成 Rust semver 可解析的形式。
/// 连字符区间等暂不支持的写法返回 None，调用方按「无法证明一致」处理。
fn normalize_npm_range(branch: &str) -> Option<String> {
    let tokens: Vec<String> = branch
        .replace(',', " ")
        .split_whitespace()
        .map(str::to_string)
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let operators = ["<=", ">=", "<", ">", "=", "~", "^"];
    let mut merged: Vec<String> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let token = tokens[i].clone();
        if operators.contains(&token.as_str()) {
            let next = tokens.get(i + 1)?;
            merged.push(format!("{token}{next}"));
            i += 2;
            continue;
        }
        if token == "-" {
            return None;
        }
        merged.push(token);
        i += 1;
    }
    let out = merged
        .into_iter()
        .map(|token| {
            let lower = token.to_ascii_lowercase();
            if lower == "x" || lower == "*" {
                "*".to_string()
            } else if lower.ends_with(".x") {
                format!("{}.*", &token[..token.len() - 2])
            } else {
                token
            }
        })
        .collect::<Vec<_>>()
        .join(",");
    Some(out)
}

/// 范围是否能覆盖某个具体版本；None 表示该写法无法解析、不能据此判定一致
fn range_covers(range: &str, version: &Version) -> Option<bool> {
    let mut parsed_any = false;
    for branch in range.split("||") {
        let Some(normalized) = normalize_npm_range(branch) else {
            continue;
        };
        let Ok(req) = VersionReq::parse(&normalized) else {
            continue;
        };
        parsed_any = true;
        if req.matches(version) {
            return Some(true);
        }
    }
    parsed_any.then_some(false)
}

/// 同一目录、同一 key 的多条 pin 是否真的冲突：
/// 范围若能覆盖具体版本（例如 engines `>=26.13.0` vs devEngines `26.13.0`）就视为一致；
/// 只有同类语义出现不同值才算冲突。
fn group_conflicts(entries: &[&PinEntry]) -> bool {
    let mut exacts: Vec<Version> = Vec::new();
    let mut ranges: Vec<&str> = Vec::new();
    let mut others: Vec<&str> = Vec::new();
    for entry in entries {
        match version_spec(entry) {
            VersionSpec::Exact(v) => exacts.push(v),
            VersionSpec::Range(r) => ranges.push(r),
            VersionSpec::Other(o) => others.push(o),
        }
    }

    // lts / latest 这类字面量无法按语义比较，沿用原来的字符串比较
    if !others.is_empty() {
        let mut values: Vec<&str> = entries.iter().map(|e| e.value.trim()).collect();
        values.sort_unstable();
        values.dedup();
        return values.len() > 1;
    }

    let mut distinct_exact: Vec<Version> = Vec::new();
    for version in &exacts {
        if !distinct_exact.contains(version) {
            distinct_exact.push(version.clone());
        }
    }
    if distinct_exact.len() > 1 {
        return true;
    }

    let mut distinct_ranges: Vec<String> = Vec::new();
    for range in &ranges {
        let key = range.split_whitespace().collect::<Vec<_>>().join(" ");
        if !distinct_ranges.contains(&key) {
            distinct_ranges.push(key);
        }
    }
    if distinct_ranges.len() > 1 {
        return true;
    }

    // 范围 + 具体版本：范围必须覆盖所有具体版本
    for range in &ranges {
        for version in &exacts {
            if !matches!(range_covers(range, version), Some(true)) {
                return true;
            }
        }
    }
    false
}

/// 读取单行版本文件，忽略空行与 `#` 注释
fn first_value(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| l.trim_start_matches('v').to_string())
}

fn push_text_entry(out: &mut Vec<PinEntry>, path: &Path, depth: usize, kind: &str, raw: String) {
    let value = raw.trim().trim_start_matches('v').to_string();
    out.push(PinEntry {
        path: norm(path),
        dir: norm(path.parent().unwrap_or(path)),
        file: path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string(),
        kind: kind.to_string(),
        key: "node".to_string(),
        raw,
        value,
        depth,
        effective: false,
        shadowed_by: None,
    });
}

fn collect_package_json(
    out: &mut Vec<PinEntry>,
    path: &Path,
    depth: usize,
    warnings: &mut Vec<String>,
) {
    let text = match fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) => {
            warnings.push(format!("无法读取 {}: {e}", norm(path)));
            return;
        }
    };
    let json: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            warnings.push(format!("{} 解析失败，已跳过其 pin 字段: {e}", norm(path)));
            return;
        }
    };
    let file = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("package.json")
        .to_string();
    let mut push = |kind: &str, key: &str, raw: String| {
        out.push(PinEntry {
            path: norm(path),
            dir: norm(path.parent().unwrap_or(path)),
            file: file.clone(),
            kind: kind.to_string(),
            key: key_name(key),
            value: raw.trim().to_string(),
            raw,
            depth,
            effective: false,
            shadowed_by: None,
        });
    };

    for section in ["engines", "volta"] {
        if let Some(obj) = json.get(section).and_then(|v| v.as_object()) {
            for key in ["node", "npm", "pnpm", "yarn", "bun"] {
                if let Some(v) = obj.get(key).and_then(|v| v.as_str()) {
                    if !v.trim().is_empty() {
                        if section == "engines" && key == "node" && !is_semver_spec(v) {
                            warnings.push(format!(
                                "{} 的 engines.node = {} 不是有效的 semver；Vite+ 1.8.0 会忽略该来源，实际版本可能来自上层配置或全局默认。",
                                norm(path),
                                v.trim()
                            ));
                        }
                        push(
                            &format!("package.json · {section}.{key}"),
                            key,
                            v.to_string(),
                        );
                    }
                }
            }
        }
    }

    if let Some(pm) = json.get("packageManager").and_then(|v| v.as_str()) {
        if !pm.trim().is_empty() {
            let (name, version) = pm.split_once('@').unwrap_or((pm, ""));
            push("package.json · packageManager", name, version.to_string());
        }
    }

    if let Some(dev) = json.get("devEngines").and_then(|v| v.as_object()) {
        for (slot, value) in dev {
            let Some(obj) = value.as_object() else {
                continue;
            };
            let Some(name) = obj.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(version) = obj.get("version").and_then(|v| v.as_str()) else {
                continue;
            };
            if !version.trim().is_empty() {
                if slot == "runtime"
                    && name.eq_ignore_ascii_case("node")
                    && !is_semver_spec(version)
                {
                    warnings.push(format!(
                        "{} 的 devEngines.runtime.version = {} 不是有效的 semver；Vite+ 1.8.0 起该字段不接受 lts / latest 别名，默认报错（onFail 为 download 时改为下载，为 warn / ignore 时跳过该来源）。请改用具体版本，或把别名写到 .node-version / .nvmrc，或执行 `vp env pin lts`。",
                        norm(path),
                        version.trim()
                    ));
                }
                push(
                    &format!("package.json · devEngines.{slot}"),
                    name,
                    version.to_string(),
                );
            }
        }
    }
}

/// 从 cwd 向上扫描所有 pin 来源，并计算每个工具真正生效的那一条。
pub fn inspect(cwd: &Path) -> PinReport {
    let cwd = if cwd.is_dir() {
        cwd.to_path_buf()
    } else {
        PathBuf::from(cwd)
    };
    let cwd_text = norm(&cwd);
    let mut entries: Vec<PinEntry> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut root = cwd.clone();
    let mut dir: Option<&Path> = Some(cwd.as_path());

    for depth in 0..MAX_DEPTH {
        let Some(d) = dir else { break };
        root = d.to_path_buf();
        for name in NODE_FILES {
            let p = d.join(name);
            if p.is_file() {
                if let Ok(text) = fs::read_to_string(&p) {
                    if let Some(v) = first_value(&text) {
                        push_text_entry(&mut entries, &p, depth, name, v);
                    }
                }
            }
        }
        let pkg = d.join("package.json");
        if pkg.is_file() {
            collect_package_json(&mut entries, &pkg, depth, &mut warnings);
        }
        dir = d.parent();
    }

    // 越近越优先；同目录下专用文件优先
    entries.sort_by(|a, b| {
        a.depth
            .cmp(&b.depth)
            .then(rank(&a.file).cmp(&rank(&b.file)))
            .then(a.path.cmp(&b.path))
    });

    // 每个 key 取最近、优先级最高的一条作为生效值
    let keys = ["node", "npm", "pnpm", "yarn", "bun"];
    for key in keys {
        let mut winner: Option<usize> = None;
        for i in 0..entries.len() {
            if entries[i].key != key {
                continue;
            }
            match winner {
                None => {
                    entries[i].effective = true;
                    winner = Some(i);
                }
                Some(w) => {
                    let path = entries[w].path.clone();
                    entries[i].shadowed_by = Some(path);
                }
            }
        }
    }

    // 同目录同 key 出现语义不一致的值 → 冲突（例如 .nvmrc 与 engines.node 不一致）；
    // 范围与具体版本若兼容（engines `>=26.13.0` vs devEngines `26.13.0`）不算冲突
    let mut conflicts: Vec<PinConflict> = Vec::new();
    let mut seen: std::collections::HashMap<(String, String), Vec<&PinEntry>> =
        std::collections::HashMap::new();
    for e in &entries {
        seen.entry((lower(&e.dir), e.key.clone()))
            .or_default()
            .push(e);
    }
    for ((dir, key), group) in seen {
        if !group_conflicts(&group) {
            continue;
        }
        let mut values: Vec<String> = Vec::new();
        for e in group {
            if !values.contains(&e.value) {
                values.push(e.value.clone());
            }
        }
        conflicts.push(PinConflict {
            key,
            dir,
            values,
        });
    }

    // 上层目录的 pin 会命中所有子目录，必须显式提醒
    for e in &entries {
        if !e.effective {
            continue;
        }
        if e.depth > 0 {
            warnings.push(format!(
                "{} 的 {} = {} 来自上层目录（{}），会影响其下所有子目录（含当前项目）。",
                e.file, e.key, e.raw, e.dir
            ));
        }
    }
    if entries.iter().any(|e| !e.effective) {
        warnings.push(
            "同一工具有多处固定，界面按「最近目录优先、同目录专用文件优先」展示；实际以 vp env doctor 为准。"
                .to_string(),
        );
    }

    PinReport {
        cwd: cwd_text,
        root: norm(&root),
        entries,
        conflicts,
        warnings,
    }
}

/// 从 specs 里拆出 (工具名, 版本)
pub fn split_spec(spec: &str) -> (String, String) {
    let s = spec.trim();
    if let Some((name, ver)) = s.split_once('@') {
        if !name.trim().is_empty() {
            return (key_name(name), ver.trim().to_string());
        }
    }
    ("node".to_string(), s.trim_start_matches('v').to_string())
}

/// 向上找到最近的 package.json（用于 workspace 根）
pub fn workspace_manifest(cwd: &Path) -> PathBuf {
    let mut dir = Some(cwd);
    while let Some(d) = dir {
        let p = d.join("package.json");
        if p.is_file() {
            return p;
        }
        dir = d.parent();
    }
    cwd.join("package.json")
}

/// vp 固定包管理器前必须已有 manifest；返回路径与是否由本次操作创建。
pub fn ensure_manifest(cwd: &Path) -> Result<(PathBuf, bool), String> {
    let path = workspace_manifest(cwd);
    if path.is_file() {
        return Ok((path, false));
    }
    atomic_write(&path, "{}\n")?;
    Ok((path, true))
}

fn node_target_path(cwd: &Path, target: &str) -> PathBuf {
    match target {
        "nvmrc" => cwd.join(".nvmrc"),
        _ => cwd.join(".node-version"),
    }
}

fn read_optional(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

fn preview_pin(
    cwd: &Path,
    specs: &[(String, String)],
    target: &str,
) -> Result<Vec<PinChange>, String> {
    let node = specs.iter().find(|(name, _)| name == "node");
    let explicit_text = matches!(target, "nvmrc" | "node-version");
    if explicit_text && node.is_none() {
        return Err("文本目标需要同时固定 Node 版本。".to_string());
    }
    let automatic_text = if target.is_empty() && node.is_some() {
        if cwd.join(".node-version").is_file() {
            Some("node-version")
        } else if cwd.join(".nvmrc").is_file() {
            Some("nvmrc")
        } else {
            None
        }
    } else {
        None
    };
    let text_target = if explicit_text {
        Some(target)
    } else {
        automatic_text
    };

    let mut changes = Vec::new();
    if let (Some(text_target), Some((_, version))) = (text_target, node) {
        let path = node_target_path(cwd, text_target);
        let before = read_optional(&path).and_then(|text| first_value(&text));
        let action = if before.is_none() {
            "create"
        } else if before.as_deref() == Some(version.as_str()) {
            "unchanged"
        } else {
            "update"
        };
        changes.push(PinChange {
            path: norm(&path),
            file: path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(".node-version")
                .to_string(),
            kind: text_target.to_string(),
            key: "node".to_string(),
            action: action.to_string(),
            before,
            after: Some(version.clone()),
            predicted: true,
        });
    }

    let path = workspace_manifest(cwd);
    let existed = path.is_file();
    let original = if existed {
        Some(fs::read_to_string(&path).map_err(|e| format!("读取 {} 失败: {e}", norm(&path)))?)
    } else {
        None
    };
    let mut json = match original.as_deref() {
        Some(text) => serde_json::from_str::<serde_json::Value>(text)
            .map_err(|e| format!("{} 解析失败: {e}", norm(&path)))?,
        None => serde_json::json!({}),
    };
    if !json.is_object() {
        return Err(format!("{} 不是 JSON 对象，无法预览。", norm(&path)));
    }
    let mut notes = Vec::new();
    let parts = apply_field_sync(&mut json, specs, &mut notes);
    if !parts.is_empty() {
        changes.push(PinChange {
            path: norm(&path),
            file: "package.json".to_string(),
            kind: "package.json · 版本字段同步".to_string(),
            key: "package".to_string(),
            action: if existed { "update" } else { "create" }.to_string(),
            before: Some(
                parts
                    .iter()
                    .map(|(slot, before, _)| format!("{slot} = {before}"))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            after: Some(
                parts
                    .iter()
                    .map(|(slot, _, after)| format!("{slot} = {after}"))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            predicted: true,
        });
    }
    Ok(changes)
}

/// 预测 pin / unpin 会改动哪些文件与字段（不落盘）。
/// `target` 为空时按 vp 的自动策略推断：Node 写 `.node-version`，
/// 包管理器写 workspace 根 `package.json` 的 `packageManager`。
/// pin 方向额外包含「版本字段同步」：补齐 Vite+ 推荐配置，并更新已存在的
/// `volta` 等同工具版本字段。
pub fn preview(
    cwd: &Path,
    specs: &[String],
    target: &str,
    unpin: bool,
) -> Result<Vec<PinChange>, String> {
    let specs: Vec<(String, String)> = specs
        .iter()
        .map(|s| split_spec(s))
        .filter(|(_, ver)| !ver.is_empty())
        .collect();
    if specs.is_empty() {
        return Err("请填写要固定的版本，例如 22.11.0、pnpm@10.18.0".to_string());
    }
    if !unpin {
        return preview_pin(cwd, &specs, target);
    }

    let text_target = matches!(target, "nvmrc" | "node-version");
    let manifest_target = matches!(target, "dev-engines" | "package-manager");
    let auto = target.is_empty();

    let node_specs: Vec<&(String, String)> = specs.iter().filter(|(k, _)| k == "node").collect();
    let pm_specs: Vec<&(String, String)> = specs.iter().filter(|(k, _)| k != "node").collect();

    let mut changes = Vec::new();

    if text_target || (auto && !node_specs.is_empty()) {
        if text_target && node_specs.is_empty() {
            return Err("文本目标需要同时固定 Node 版本。".to_string());
        }
        let path = if text_target {
            node_target_path(cwd, target)
        } else {
            node_target_path(cwd, "node-version")
        };
        let file = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(".node-version")
            .to_string();
        let before = read_optional(&path).and_then(|t| first_value(&t));
        let after = node_specs.first().map(|(_, v)| v.clone());
        let action = if unpin {
            if before.is_some() {
                "remove"
            } else {
                "unchanged"
            }
        } else if before.is_none() {
            "create"
        } else if before.as_deref() == after.as_deref() {
            "unchanged"
        } else {
            "update"
        };
        changes.push(PinChange {
            path: norm(&path),
            file,
            kind: if target == "nvmrc" {
                "nvmrc"
            } else {
                "node-version"
            }
            .to_string(),
            key: "node".to_string(),
            action: action.to_string(),
            before,
            after: if unpin { None } else { after },
            predicted: true,
        });
    }

    // workspace 根 manifest：vp 写入目标与「版本字段同步」共用同一份解析，
    // 预览里先应用 vp 的写入，再在其结果上同步其它字段，保证与实际落盘一致
    let manifest_path = workspace_manifest(cwd);
    let manifest_existed = manifest_path.is_file();
    let manifest_raw = read_optional(&manifest_path);
    // 原文件存在但解析失败 → 按原逻辑只在真的要写 manifest 时报错
    let manifest_parsed = manifest_raw
        .as_deref()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(t).ok());
    let manifest_invalid = manifest_raw.is_some() && manifest_parsed.is_none();
    let manifest_is_object = manifest_parsed
        .as_ref()
        .map(|v| v.is_object())
        .unwrap_or(true);
    let mut json = manifest_parsed.unwrap_or_else(|| serde_json::json!({}));

    let mut before_parts: Vec<String> = Vec::new();
    let mut after_parts: Vec<String> = Vec::new();
    let mut touched = false;
    let mut vp_wrote_manifest = false;
    // vp 的自动策略：已有顶层 packageManager 就更新它，否则写 devEngines 条目
    let auto_write_dev_pm = auto && json.get("packageManager").is_none();

    if manifest_target
        || (auto && !pm_specs.is_empty())
        || (target == "dev-engines" && !node_specs.is_empty())
    {
        if manifest_invalid || !manifest_is_object {
            return Err(format!("{} 不是 JSON 对象，无法预览。", norm(&manifest_path)));
        }
        vp_wrote_manifest = true;

        for (name, version) in &specs {
            let (slot, old, new) = if *name == "node" {
                if target == "dev-engines" {
                    let old = json
                        .pointer("/devEngines/runtime/version")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    if !unpin {
                        json["devEngines"]["runtime"] =
                            serde_json::json!({ "name": "node", "version": version });
                    }
                    ("devEngines.runtime", old, version.clone())
                } else {
                    let old = json
                        .pointer("/engines/node")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    if unpin {
                        if let Some(obj) = json.get_mut("engines").and_then(|v| v.as_object_mut()) {
                            obj.remove("node");
                        }
                    } else {
                        json["engines"]["node"] = serde_json::json!(version);
                    }
                    ("engines.node", old, version.clone())
                }
            } else if target == "dev-engines" || auto_write_dev_pm {
                let old = json
                    .pointer("/devEngines/packageManager/version")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                if !unpin {
                    json["devEngines"]["packageManager"] =
                        serde_json::json!({ "name": name, "version": version });
                }
                (
                    "devEngines.packageManager",
                    old,
                    format!("{name}@{version}"),
                )
            } else {
                let old = json
                    .get("packageManager")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                if unpin {
                    if let Some(obj) = json.as_object_mut() {
                        obj.remove("packageManager");
                    }
                } else {
                    json["packageManager"] = serde_json::json!(format!("{name}@{version}"));
                }
                ("packageManager", old, format!("{name}@{version}"))
            };
            touched = true;
            before_parts.push(match old {
                Some(v) => format!("{slot} = {v}"),
                None => format!("{slot} = （未设置）"),
            });
            after_parts.push(if unpin {
                format!("{slot} = （移除）")
            } else {
                format!("{slot} = {new}")
            });
        }
    }

    if touched {
        let file = manifest_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("package.json")
            .to_string();
        changes.push(PinChange {
            path: norm(&manifest_path),
            file,
            kind: if !vp_wrote_manifest {
                "package.json · 版本字段同步"
            } else if target == "dev-engines" || auto_write_dev_pm {
                "package.json · devEngines"
            } else {
                "package.json · packageManager / engines"
            }
            .to_string(),
            key: "package".to_string(),
            action: if !manifest_existed {
                if unpin {
                    "unchanged"
                } else {
                    "create"
                }
            } else {
                "update"
            }
            .to_string(),
            before: Some(before_parts.join("\n")),
            after: Some(after_parts.join("\n")),
            predicted: true,
        });
    }

    Ok(changes)
}

/* ------------------------------------------------------- 版本字段同步 */

/// `vp env pin` 之后的补充同步结果：真实发生的变更 + 未同步的原因
#[derive(Default)]
pub struct SyncOutcome {
    pub changes: Vec<PinChange>,
    pub notes: Vec<String>,
}

/// 解析 npm 别名依赖：`npm:@voidzero-dev/vite-plus-core@8.3.8001` → 包名 + 版本
pub fn parse_npm_alias(spec: &str) -> Option<(String, String)> {
    let s = spec.trim().strip_prefix("npm:")?;
    let idx = s.rfind('@')?;
    if idx == 0 {
        return None;
    }
    let name = s[..idx].trim().to_string();
    let version = s[idx + 1..].trim().to_string();
    if name.is_empty() || version.is_empty() {
        return None;
    }
    Some((name, version))
}

/// 具体版本 → 直接替换；范围 → 保留操作符，把其中的版本数字改写到固定值
/// （`>=26.13.1` + `26.14.0` → `>=26.14.0`），保证固定后没有并存的旧版本要求；
/// 别名（lts / latest 等）或无法解析的写法 → None
fn sync_constraint(old: &str, new_version: &str) -> Option<String> {
    parse_exact_version(new_version)?;
    let trimmed = old.trim();
    if parse_exact_version(trimmed).is_some() {
        return Some(new_version.trim().to_string());
    }
    if looks_like_range(trimmed) {
        // 连字符区间等 retarget 处理不了的写法直接放弃，避免把范围改坏
        let parsable = trimmed
            .split("||")
            .all(|branch| normalize_npm_range(branch).is_some());
        if !parsable {
            return None;
        }
        return Some(retarget_range(trimmed, new_version.trim()));
    }
    None
}

/// 保留操作符与结构，把范围里的具体版本数字替换为新版本（`>=26.13.1` → `>=27.0.0`）。
/// `*` / `x` / 别名等 token 原样保留。
fn retarget_range(range: &str, new_version: &str) -> String {
    range
        .split("||")
        .map(|branch| {
            branch
                .split_whitespace()
                .map(|token| retarget_token(token, new_version))
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect::<Vec<_>>()
        .join(" || ")
}

fn retarget_token(token: &str, new_version: &str) -> String {
    let ops: String = token
        .chars()
        .take_while(|c| matches!(c, '^' | '~' | '<' | '>' | '=' | 'v'))
        .collect();
    let rest = &token[ops.len()..];
    let trailing_comma = rest.ends_with(',');
    let core = rest.trim_end_matches(',');
    if parse_exact_version(core).is_some() {
        format!("{ops}{new_version}{}", if trailing_comma { "," } else { "" })
    } else {
        token.to_string()
    }
}

fn value_before(value: Option<&serde_json::Value>) -> String {
    value
        .map(|v| {
            v.as_str()
                .map(str::to_string)
                .unwrap_or_else(|| v.to_string())
        })
        .unwrap_or_else(|| "（未设置）".to_string())
}

fn sync_dev_engine(
    json: &mut serde_json::Value,
    name: &str,
    version: &str,
    parts: &mut Vec<(String, String, String)>,
    notes: &mut Vec<String>,
) {
    if json.get("devEngines").is_none() {
        json["devEngines"] = serde_json::json!({});
    }
    let Some(dev) = json.get_mut("devEngines").and_then(|v| v.as_object_mut()) else {
        notes.push("devEngines 不是对象结构，未同步。".to_string());
        return;
    };
    let slot = if name == "node" {
        "runtime"
    } else {
        "packageManager"
    };
    if dev.get(slot).is_none() {
        dev.insert(slot.to_string(), serde_json::json!({}));
    }
    let Some(obj) = dev.get_mut(slot).and_then(|v| v.as_object_mut()) else {
        notes.push(format!("devEngines.{slot} 不是对象结构，未同步。"));
        return;
    };
    for (field, after) in [
        ("name", name),
        ("version", version.trim()),
        ("onFail", "download"),
    ] {
        if obj.get(field).and_then(|v| v.as_str()) == Some(after) {
            continue;
        }
        let before = value_before(obj.get(field));
        obj.insert(field.to_string(), serde_json::json!(after));
        parts.push((
            format!("devEngines.{slot}.{field}"),
            before,
            after.to_string(),
        ));
    }
}

/// 把 specs 同步成 Vite+ 推荐配置：Node 写 devEngines.runtime 与 engines.node，
/// 包管理器同时写 devEngines.packageManager 与顶层 packageManager；其它已存在字段一并更新。
fn apply_field_sync(
    json: &mut serde_json::Value,
    specs: &[(String, String)],
    notes: &mut Vec<String>,
) -> Vec<(String, String, String)> {
    let mut parts: Vec<(String, String, String)> = Vec::new();
    for (name, version) in specs {
        if parse_exact_version(version).is_none() {
            notes.push(format!(
                "固定值 {name}@{version} 不是具体版本，未同步 package.json 版本字段。"
            ));
            continue;
        }

        sync_dev_engine(json, name, version, &mut parts, notes);

        if name == "node" {
            if json.get("engines").is_none() {
                json["engines"] = serde_json::json!({});
            }
            let Some(engines) = json.get_mut("engines").and_then(|v| v.as_object_mut()) else {
                notes.push("engines 不是对象结构，未同步 engines.node。".to_string());
                continue;
            };
            let after = format!(">={}", version.trim());
            if engines.get("node").and_then(|v| v.as_str()) != Some(after.as_str()) {
                let before = value_before(engines.get("node"));
                engines.insert("node".into(), serde_json::json!(after.clone()));
                parts.push(("engines.node".into(), before, after));
            }
        } else {
            let after = format!("{name}@{}", version.trim());
            if json.get("packageManager").and_then(|v| v.as_str()) != Some(after.as_str()) {
                let before = value_before(json.get("packageManager"));
                json["packageManager"] = serde_json::json!(after.clone());
                parts.push(("packageManager".into(), before, after));
            }
        }

        // engines.node 已统一为 >=固定版本；其它已有约束保留操作符，只替换其中的版本数字。
        for section in ["engines", "volta"] {
            if section == "engines" && name == "node" {
                continue;
            }
            let Some(old) = json
                .get(section)
                .and_then(|s| s.get(name.as_str()))
                .and_then(|v| v.as_str())
                .map(str::to_string)
            else {
                continue;
            };
            match sync_constraint(&old, version) {
                Some(after) if after != old.trim() => {
                    parts.push((
                        format!("{section}.{name}"),
                        old.trim().to_string(),
                        after.clone(),
                    ));
                    json[section][name.as_str()] = serde_json::json!(after);
                }
                Some(_) => {}
                None => notes.push(format!(
                    "{section}.{name} = {} 无法解析为版本约束，未同步。",
                    old.trim()
                )),
            }
        }
    }
    parts
}

/// 固定后补齐 workspace 根 package.json 的 Vite+ 配置并同步已有版本字段。
/// manifest 不存在时在当前项目创建；specs 为空时不做变更。
pub fn sync_pin_fields(cwd: &Path, specs: &[String]) -> Result<SyncOutcome, String> {
    let parsed: Vec<(String, String)> = specs
        .iter()
        .map(|s| split_spec(s))
        .filter(|(_, ver)| !ver.is_empty())
        .collect();
    if parsed.is_empty() {
        return Ok(SyncOutcome::default());
    }
    let path = workspace_manifest(cwd);
    let existed = path.is_file();
    let text = if existed {
        fs::read_to_string(&path).map_err(|e| format!("读取 {} 失败: {e}", norm(&path)))?
    } else {
        String::new()
    };
    let mut json: serde_json::Value = if existed {
        serde_json::from_str(&text).map_err(|e| format!("{} 解析失败: {e}", norm(&path)))?
    } else {
        serde_json::json!({})
    };
    if !json.is_object() {
        return Err(format!(
            "{} 不是 JSON 对象，无法同步版本字段。",
            norm(&path)
        ));
    }
    let mut notes = Vec::new();
    let parts = apply_field_sync(&mut json, &parsed, &mut notes);
    let mut changes = Vec::new();
    if !parts.is_empty() {
        write_manifest(&path, &text, &json)?;
        changes.push(PinChange {
            path: norm(&path),
            file: path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("package.json")
                .to_string(),
            kind: "package.json · 版本字段同步".to_string(),
            key: "package".to_string(),
            action: if existed { "update" } else { "create" }.to_string(),
            before: Some(
                parts
                    .iter()
                    .map(|(slot, before, _)| format!("{slot} = {before}"))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            after: Some(
                parts
                    .iter()
                    .map(|(slot, _, after)| format!("{slot} = {after}"))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            predicted: false,
        });
    }
    Ok(SyncOutcome { changes, notes })
}

/// 把同步产出的 PinChange 压成「字段: before → after」可读行（供命令输出追加）
pub fn changes_as_lines(changes: &[PinChange]) -> Vec<String> {
    let mut out = Vec::new();
    for change in changes {
        let before_lines: Vec<&str> = change
            .before
            .as_deref()
            .map(|s| s.lines().collect())
            .unwrap_or_default();
        let after_lines: Vec<&str> = change
            .after
            .as_deref()
            .map(|s| s.lines().collect())
            .unwrap_or_default();
        for (before, after) in before_lines.iter().zip(after_lines.iter()) {
            let (bs, ba) = (format!("{before}"), format!("{after}"));
            let label = bs
                .split_once(" = ")
                .map(|(l, _)| l.to_string())
                .unwrap_or_default();
            let from = bs.split_once(" = ").map(|(_, v)| v).unwrap_or(before);
            let to = ba.split_once(" = ").map(|(_, v)| v).unwrap_or(after);
            out.push(format!("{label}: {from} → {to}"));
        }
    }
    out
}

/// 探测原文件的缩进（取第一个以 `"` 开头的行的前导空白）
fn detect_indent(text: &str) -> String {
    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with('"') {
            if let Some(ws) = line.strip_suffix(trimmed) {
                if !ws.is_empty() {
                    return ws.to_string();
                }
            }
        }
    }
    "  ".to_string()
}

/// 同目录临时文件 + rename 原子替换；Windows 下目标被短暂占用时重试
fn atomic_write(path: &Path, contents: &str) -> Result<(), String> {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_file_name(format!(
        "{}.{}.{}.tmp",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("package.json"),
        std::process::id(),
        n
    ));
    fs::write(&tmp, contents).map_err(|e| format!("写入临时文件失败 {:?}: {e}", tmp))?;
    for attempt in 0..10 {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let transient = matches!(e.raw_os_error(), Some(5) | Some(32) | Some(33));
                if transient && attempt < 9 {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                }
                let _ = fs::remove_file(&tmp);
                return Err(format!("替换 {:?} 失败: {e}", path));
            }
        }
    }
    unreachable!()
}

/// 保持原文件缩进与换行风格写回 manifest（serde_json preserve_order 保持键序）
pub fn write_manifest(path: &Path, original: &str, json: &serde_json::Value) -> Result<(), String> {
    let indent = detect_indent(original);
    let crlf = original.contains("\r\n");
    let trailing_newline = original.is_empty() || original.ends_with('\n');
    let mut buf = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(indent.as_bytes());
    let mut ser = serde_json::Serializer::with_formatter(&mut buf, formatter);
    serde::Serialize::serialize(json, &mut ser)
        .map_err(|e| format!("序列化 {} 失败: {e}", norm(path)))?;
    let mut out = String::from_utf8(buf).map_err(|e| format!("编码 {} 内容失败: {e}", norm(path)))?;
    if crlf {
        out = out.replace('\n', "\r\n");
    }
    if trailing_newline {
        out.push_str(if crlf { "\r\n" } else { "\n" });
    }
    atomic_write(path, &out)
}

/// 把将要改动的文件复制到应用数据目录下的 `pin-backups/<stamp>/`。
/// 只允许复制已存在的普通文件，避免把目录或任意路径带进来。
pub fn backup(files: &[String], dest_root: &Path) -> Result<PinBackup, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = dest_root.join(format!("pin-backups/{stamp}"));
    fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败 {:?}: {e}", dir))?;
    let mut saved = Vec::new();
    for (i, raw) in files.iter().enumerate() {
        let p = PathBuf::from(raw);
        if !p.is_file() {
            continue;
        }
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("file");
        let target = dir.join(format!("{i}-{name}"));
        fs::copy(&p, &target).map_err(|e| format!("备份 {:?} 失败: {e}", p))?;
        saved.push(norm(&p));
    }
    Ok(PinBackup {
        dir: norm(&dir),
        files: saved,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "envmanager-pin-test-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn splits_specs() {
        assert_eq!(split_spec("22.11.0"), ("node".into(), "22.11.0".into()));
        assert_eq!(split_spec("node@22"), ("node".into(), "22".into()));
        assert_eq!(
            split_spec("pnpm@10.18.0"),
            ("pnpm".into(), "10.18.0".into())
        );
        assert_eq!(split_spec("lts"), ("node".into(), "lts".into()));
    }

    #[test]
    fn reads_first_non_comment_line() {
        assert_eq!(
            first_value("# comment\n\nv22.11.0\n"),
            Some("22.11.0".into())
        );
        assert_eq!(first_value("  "), None);
    }

    #[test]
    fn nearest_pin_wins_and_conflicts_are_reported() {
        let dir = temp_dir("inspect");
        let root = dir.join("root");
        let child = root.join("child");
        fs::create_dir_all(&child).unwrap();
        fs::write(root.join(".nvmrc"), "20\n").unwrap();
        fs::write(child.join(".node-version"), "22\n").unwrap();
        fs::write(
            child.join("package.json"),
            r#"{"engines":{"node":"24"},"packageManager":"pnpm@10.18.0"}"#,
        )
        .unwrap();

        let report = inspect(&child);
        let node: Vec<&PinEntry> = report.entries.iter().filter(|e| e.key == "node").collect();
        assert_eq!(node.len(), 3);
        let effective = node.iter().filter(|e| e.effective).collect::<Vec<_>>();
        assert_eq!(effective.len(), 1);
        // 同目录专用文件优先于 package.json
        assert_eq!(effective[0].value, "22");
        assert!(report.conflicts.iter().any(|c| c.key == "node"));
        assert!(report.entries.iter().any(|e| !e.effective));
        // 上层目录的 pin 被更近的 pin 覆盖时，提示「同一工具有多处固定」
        assert!(report.warnings.iter().any(|w| w.contains("同一工具")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn range_and_exact_pins_are_compatible() {
        let dir = temp_dir("range-exact");
        let project = dir.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(
            project.join("package.json"),
            r#"{"engines":{"node":">=26.13.0"},"devEngines":{"runtime":{"name":"node","version":"26.13.0"}}}"#,
        )
        .unwrap();

        // engines 的范围覆盖 devEngines 的具体版本 → 不是冲突
        let report = inspect(&project);
        assert!(
            report.conflicts.is_empty(),
            "unexpected: {:?}",
            report.conflicts
        );

        // 范围覆盖不到具体版本时仍应报冲突
        fs::write(
            project.join("package.json"),
            r#"{"engines":{"node":">=28"},"devEngines":{"runtime":{"name":"node","version":"26.13.0"}}}"#,
        )
        .unwrap();
        let report = inspect(&project);
        let node = report.conflicts.iter().find(|c| c.key == "node").unwrap();
        assert_eq!(node.values, vec![">=28".to_string(), "26.13.0".to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dev_engines_partial_version_is_treated_as_range() {
        let dir = temp_dir("devengines-range");
        let project = dir.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join(".node-version"), "24.5.0\n").unwrap();
        fs::write(
            project.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"24"}}}"#,
        )
        .unwrap();

        // `24` 在 npm semver 里是范围（>=24 <25），覆盖 .node-version 的具体版本 → 不冲突
        let report = inspect(&project);
        assert!(
            report.conflicts.is_empty(),
            "unexpected: {:?}",
            report.conflicts
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn alias_pins_get_180_warnings() {
        let dir = temp_dir("alias-pins");
        fs::write(
            dir.join("package.json"),
            r#"{"engines":{"node":"lts"},"devEngines":{"runtime":{"name":"node","version":"latest"}}}"#,
        )
        .unwrap();

        let report = inspect(&dir);
        assert!(report
            .warnings
            .iter()
            .any(|w| w.contains("engines.node") && w.contains("1.8.0")));
        assert!(report
            .warnings
            .iter()
            .any(|w| w.contains("devEngines.runtime.version") && w.contains("1.8.0")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn effective_pin_in_parent_directory_is_flagged() {
        let dir = temp_dir("inspect-parent");
        let root = dir.join("root");
        let child = root.join("child");
        fs::create_dir_all(&child).unwrap();
        fs::write(root.join(".nvmrc"), "20\n").unwrap();
        let report = inspect(&child);
        let effective: Vec<&PinEntry> = report.entries.iter().filter(|e| e.effective).collect();
        assert_eq!(effective.len(), 1);
        assert_eq!(effective[0].depth, 1);
        assert!(report.warnings.iter().any(|w| w.contains("上层目录")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_node_version_file() {
        let dir = temp_dir("preview-text");
        assert_eq!(
            preview(&dir, &["22".into()], "node-version", false).unwrap()[0].action,
            "create"
        );
        fs::write(dir.join(".node-version"), "20\n").unwrap();
        let changes = preview(&dir, &["22".into()], "node-version", false).unwrap();
        assert_eq!(changes[0].action, "update");
        assert_eq!(changes[0].before.as_deref(), Some("20"));
        assert_eq!(changes[0].after.as_deref(), Some("22"));
        let removed = preview(&dir, &["22".into()], "node-version", true).unwrap();
        assert_eq!(removed[0].action, "remove");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_package_json_target() {
        let dir = temp_dir("preview-pkg");
        fs::write(
            dir.join("package.json"),
            r#"{"packageManager":"pnpm@9.1.0"}"#,
        )
        .unwrap();
        let changes = preview(&dir, &["pnpm@10.18.0".into()], "package-manager", false).unwrap();
        assert_eq!(changes.len(), 1);
        assert!(changes[0].before.as_deref().unwrap().contains("pnpm@9.1.0"));
        assert!(changes[0]
            .after
            .as_deref()
            .unwrap()
            .contains("pnpm@10.18.0"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_copies_existing_files_only() {
        let dir = temp_dir("backup");
        let f = dir.join(".nvmrc");
        fs::write(&f, "22\n").unwrap();
        let dest = dir.join("store");
        let out = backup(&[norm(&f), norm(&dir.join("missing"))], &dest).unwrap();
        assert_eq!(out.files.len(), 1);
        assert!(PathBuf::from(&out.dir).join("0-.nvmrc").is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    fn field_sync_fixture(dir: &Path) {
        fs::write(
            dir.join("package.json"),
            concat!(
                "{\n",
                "  \"engines\": {\n",
                "    \"node\": \">=26.13.1\",\n",
                "    \"bun\": \"1.4.5\"\n",
                "  },\n",
                "  \"volta\": {\n",
                "    \"node\": \"26.13.1\",\n",
                "    \"bun\": \"1.4.5\"\n",
                "  },\n",
                "  \"packageManager\": \"bun@1.4.5\",\n",
                "  \"devEngines\": {\n",
                "    \"runtime\": {\n",
                "      \"name\": \"node\",\n",
                "      \"version\": \"26.13.1\",\n",
                "      \"onFail\": \"warn\",\n",
                "      \"custom\": \"keep\"\n",
                "    },\n",
                "    \"packageManager\": {\n",
                "      \"name\": \"bun\",\n",
                "      \"version\": \"1.4.5\",\n",
                "      \"onFail\": \"warn\"\n",
                "    }\n",
                "  },\n",
                "  \"name\": \"fixture\"\n",
                "}\n",
            ),
        )
        .unwrap();
    }

    #[test]
    fn sync_updates_complete_vite_plus_config_for_both_versions() {
        let dir = temp_dir("sync-both");
        field_sync_fixture(&dir);
        let out = sync_pin_fields(
            &dir,
            &["node@26.14.0".into(), "bun@1.5.0".into()],
        )
        .unwrap();
        assert!(out.notes.is_empty());
        let text = fs::read_to_string(dir.join("package.json")).unwrap();
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(json.pointer("/devEngines/runtime/name").unwrap(), "node");
        assert_eq!(
            json.pointer("/devEngines/runtime/version").unwrap(),
            "26.14.0"
        );
        assert_eq!(
            json.pointer("/devEngines/runtime/onFail").unwrap(),
            "download"
        );
        assert_eq!(
            json.pointer("/devEngines/runtime/custom").unwrap(),
            "keep"
        );
        assert_eq!(
            json.pointer("/devEngines/packageManager/name").unwrap(),
            "bun"
        );
        assert_eq!(
            json.pointer("/devEngines/packageManager/version").unwrap(),
            "1.5.0"
        );
        assert_eq!(
            json.pointer("/devEngines/packageManager/onFail").unwrap(),
            "download"
        );
        assert_eq!(json.pointer("/engines/node").unwrap(), ">=26.14.0");
        assert_eq!(json.pointer("/engines/bun").unwrap(), "1.5.0");
        assert_eq!(json.pointer("/packageManager").unwrap(), "bun@1.5.0");
        assert_eq!(json.pointer("/volta/node").unwrap(), "26.14.0");
        assert_eq!(json.pointer("/volta/bun").unwrap(), "1.5.0");
        assert_eq!(json.pointer("/name").unwrap(), "fixture");
        assert!(text.starts_with("{\n  \"engines\""), "indent/key order changed");
        assert!(text.ends_with("}\n"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_creates_missing_manifest_and_is_idempotent() {
        let dir = temp_dir("sync-create");
        let specs = ["node@26.14.0".into(), "bun@1.5.0".into()];
        let out = sync_pin_fields(&dir, &specs).unwrap();
        assert_eq!(out.changes[0].action, "create");
        let text = fs::read_to_string(dir.join("package.json")).unwrap();
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            json.pointer("/devEngines/runtime/onFail").unwrap(),
            "download"
        );
        assert_eq!(
            json.pointer("/devEngines/packageManager/onFail").unwrap(),
            "download"
        );
        assert_eq!(json.pointer("/engines/node").unwrap(), ">=26.14.0");
        assert_eq!(json.pointer("/packageManager").unwrap(), "bun@1.5.0");
        assert!(text.ends_with("}\n"));
        let out = sync_pin_fields(&dir, &specs).unwrap();
        assert!(out.changes.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_strictly_retargets_ranges_and_stays_idempotent() {
        let dir = temp_dir("sync-idempotent");
        fs::write(
            dir.join("package.json"),
            r#"{"engines":{"node":">=26.13.1","bun":"1.4.5"}}"#,
        )
        .unwrap();
        // 范围覆盖固定版本时也要收窄（26.14.0 >= 26.13.1 → 改写为 >=26.14.0）
        let out = sync_pin_fields(&dir, &["node@26.14.0".into()]).unwrap();
        assert!(!out.changes.is_empty());
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("package.json")).unwrap()).unwrap();
        assert_eq!(json.pointer("/engines/node").unwrap(), ">=26.14.0");
        // 再执行一次完全相同的同步 → 无变更（幂等）
        let out = sync_pin_fields(&dir, &["node@26.14.0".into()]).unwrap();
        assert!(out.changes.is_empty(), "expected no change");
        let out = sync_pin_fields(&dir, &["bun@1.4.5".into()]).unwrap();
        assert!(!out.changes.is_empty());
        let out = sync_pin_fields(&dir, &["bun@1.4.5".into()]).unwrap();
        assert!(out.changes.is_empty());
        // 无效固定值（别名）→ 不写入，只记录提示
        let out = sync_pin_fields(&dir, &["node@lts".into()]).unwrap();
        assert!(out.changes.is_empty());
        assert!(!out.notes.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_flags_unparseable_existing_constraint() {
        let dir = temp_dir("sync-alias");
        fs::write(dir.join("package.json"), r#"{"engines":{"bun":"latest"}}"#).unwrap();
        let out = sync_pin_fields(&dir, &["bun@1.4.5".into()]).unwrap();
        assert!(!out.changes.is_empty());
        assert!(out.notes.iter().any(|n| n.contains("engines.bun")));
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("package.json")).unwrap()).unwrap();
        assert_eq!(json.pointer("/engines/bun").unwrap(), "latest");
        assert_eq!(json.pointer("/packageManager").unwrap(), "bun@1.4.5");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_text_target_includes_both_specs_and_manifest() {
        let dir = temp_dir("sync-preview");
        field_sync_fixture(&dir);
        fs::write(dir.join(".node-version"), "26.13.1\n").unwrap();
        let specs = ["node@26.14.0".into(), "bun@1.5.0".into()];
        let changes = preview(&dir, &specs, "node-version", false).unwrap();
        assert_eq!(changes.len(), 2);
        let text_change = changes.iter().find(|c| c.kind == "node-version").unwrap();
        assert_eq!(text_change.action, "update");
        assert_eq!(text_change.after.as_deref(), Some("26.14.0"));
        let manifest_change = changes
            .iter()
            .find(|c| c.kind == "package.json · 版本字段同步")
            .unwrap();
        assert_eq!(manifest_change.action, "update");
        let before = manifest_change.before.as_deref().unwrap();
        let after = manifest_change.after.as_deref().unwrap();
        assert!(before.contains("devEngines.runtime.onFail = warn"));
        assert!(after.contains("devEngines.runtime.onFail = download"));
        assert!(after.contains("devEngines.runtime.version = 26.14.0"));
        assert!(after.contains("devEngines.packageManager.version = 1.5.0"));
        assert!(after.contains("engines.node = >=26.14.0"));
        assert!(after.contains("packageManager = bun@1.5.0"));
        assert!(after.contains("volta.node = 26.14.0"));
        let unpinned = preview(&dir, &["node@26.14.0".into()], "", true).unwrap();
        assert!(unpinned
            .iter()
            .all(|c| c.kind != "package.json · 版本字段同步"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_creates_manifest_and_nvmrc_for_missing_project() {
        let dir = temp_dir("sync-create-preview");
        let specs = ["node@26.14.0".into(), "bun@1.5.0".into()];
        let changes = preview(&dir, &specs, "nvmrc", false).unwrap();
        assert_eq!(changes.len(), 2);
        assert!(changes
            .iter()
            .any(|c| c.kind == "nvmrc" && c.action == "create"));
        let manifest = changes
            .iter()
            .find(|c| c.kind == "package.json · 版本字段同步")
            .unwrap();
        assert_eq!(manifest.action, "create");
        let after = manifest.after.as_deref().unwrap();
        assert!(after.contains("devEngines.runtime.version = 26.14.0"));
        assert!(after.contains("devEngines.packageManager.version = 1.5.0"));
        assert!(after.contains("packageManager = bun@1.5.0"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_auto_updates_existing_nvmrc() {
        let dir = temp_dir("sync-auto-text");
        fs::write(dir.join("package.json"), "{}\n").unwrap();
        fs::write(dir.join(".nvmrc"), "26.13.1\n").unwrap();
        let specs = ["node@26.14.0".into(), "bun@1.5.0".into()];
        let changes = preview(&dir, &specs, "", false).unwrap();
        assert_eq!(changes.len(), 2);
        assert!(changes
            .iter()
            .any(|c| c.kind == "nvmrc" && c.action == "update"));
        assert!(changes
            .iter()
            .any(|c| c.kind == "package.json · 版本字段同步" && c.action == "update"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_npm_alias_specs() {
        assert_eq!(
            parse_npm_alias("npm:@voidzero-dev/vite-plus-core@8.3.8001"),
            Some(("@voidzero-dev/vite-plus-core".into(), "8.3.8001".into()))
        );
        assert_eq!(parse_npm_alias("npm:@voidzero-dev/nope"), None);
        assert_eq!(parse_npm_alias("^5.0.0"), None);
        assert_eq!(parse_npm_alias(""), None);
    }

    #[test]
    fn changes_as_lines_format_pairs() {
        let lines = changes_as_lines(&[PinChange {
            path: "C:\\p\\package.json".into(),
            file: "package.json".into(),
            kind: "package.json · 版本字段同步".into(),
            action: "update".into(),
            key: "package".into(),
            before: Some("packageManager = bun@1.4.5".into()),
            after: Some("packageManager = bun@1.5.0".into()),
            predicted: false,
        }]);
        assert_eq!(lines, vec!["packageManager: bun@1.4.5 → bun@1.5.0".to_string()]);
    }

    #[test]
    fn write_manifest_preserves_indent_and_crlf() {
        let dir = temp_dir("write-manifest");
        let path = dir.join("package.json");
        let original = "{\r\n  \"a\": 1,\r\n  \"b\": {\r\n    \"c\": \"x\"\r\n  }\r\n}";
        fs::write(&path, original).unwrap();
        let mut json: serde_json::Value = serde_json::from_str(original).unwrap();
        json["b"]["c"] = serde_json::json!("y");
        write_manifest(&path, original, &json).unwrap();
        let out = fs::read_to_string(&path).unwrap();
        assert!(out.contains("\r\n"));
        assert!(!out.contains("\n\""), "unexpected extra blank line");
        assert!(out.contains("\"c\": \"y\""));
        let _ = fs::remove_dir_all(&dir);
    }
}
