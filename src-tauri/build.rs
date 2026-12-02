use std::{env, fs, path::PathBuf};

/// 从 package.json 文本里取顶层 `"build": <数字>`（内部版本号）。
///
/// 这里不引 serde_json：build-dependencies 加依赖会改变 feature 解析，
/// 而本项目已为上游 indexmap 问题固定了 `resolver = "1"`，不宜再动。
/// package.json 结构稳定，扫字符串足够，取不到时回退 0（前端会当成未知）。
fn extract_build(text: &str) -> u32 {
    const KEY: &str = "\"build\"";
    let mut rest = text;
    while let Some(idx) = rest.find(KEY) {
        let after = rest[idx + KEY.len()..].trim_start();
        let after = after.strip_prefix(':').unwrap_or("").trim_start();
        let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
        if let Ok(n) = digits.parse::<u32>() {
            return n;
        }
        // 撞上 "scripts.build" 这类非数字同名字段，继续往后找
        rest = &rest[idx + KEY.len()..];
    }
    0
}

fn main() {
    // 内部版本号的唯一出处是根目录 package.json：
    // 编译期注入 APP_BUILD，前端展示与更新检测都以它为准。
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let pkg = manifest.join("../package.json");
    println!("cargo:rerun-if-changed={}", pkg.display());
    let build = fs::read_to_string(&pkg)
        .map(|text| extract_build(&text))
        .unwrap_or(0);
    println!("cargo:rustc-env=APP_BUILD={build}");

    tauri_build::build()
}
