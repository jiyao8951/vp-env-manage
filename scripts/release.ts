#!/usr/bin/env bun
// EnvManager 发版助手：统一版本号 → 归档更新日志 → 打包 → 提交打标签 → 迭代开发版号
//
// 用法：
//   bun scripts/release.ts 0.2.0              发布 0.2.0（semver 必须高于线上 version.json）
//   bun scripts/release.ts --bump             发布 package.json 里当前的开发版号（同 semver 重新构建也走这个）
//   bun scripts/release.ts 0.1.0 --allow-downgrade   特殊情况：对外重新编号（会告警）
//   bun scripts/release.ts 0.2.0 --no-build   只改版本号与清单，不打包
//   bun scripts/release.ts 0.2.0 --commit     改完 + 打包后自动提交、打标签、推送，并把开发版号迭代到下一版
//   bun scripts/release.ts 0.2.0 --next 0.3.0 指定发版后代码里留下的开发版号（默认升次版本）
//   bun scripts/release.ts 0.2.0 --no-next    发版后不迭代开发版号
//   bun scripts/release.ts 0.2.0 --notes "…"  覆盖 version.json 里的更新说明（默认取更新日志首段）
//
// 两条版本线（关键）：
//   ① 代码里的开发版号 = package.json / tauri.conf.json / Cargo.toml 的 version，永远指向「下一个要发的版本」；
//   ② 线上清单 = version.json 的 version/build，只记录「已经发出去的那一版」，用户端检测读的就是它。
// 发完 0.1.0 之后，代码里的版号会自动变成 0.2.0，而 version.json 留在 0.1.0 —— 后续提交天然属于
// 下一版，不会再出现「发版后又往已发布版本里塞改动」。这也正是 CHANGELOG 里「未发布」段一直往
// 下一个版本累积的原因。
//
// 四处版本号只能由本脚本改，不要手改任何一处；build 单调递增，只存在于 package.json 与 version.json。

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PKG = join(ROOT, "package.json");
const TAURI_CONF = join(ROOT, "src-tauri", "tauri.conf.json");
const CARGO = join(ROOT, "src-tauri", "Cargo.toml");
const MANIFEST = join(ROOT, "version.json");
const CHANGELOG = join(ROOT, "CHANGELOG.md");
const EXE = join(ROOT, "dist-release", "EnvManager.exe");

/** Gitee 仓库，与 src-tauri/src/update.rs 里的 MANIFEST_URL 必须指向同一仓库 */
const REPO = "jiyao9385/env-manager";

function fail(message: string): never {
  console.error(`!! ${message}`);
  process.exit(1);
}

// ------------------------------------------------------------------ 参数

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const positional = argv.filter((a) => !a.startsWith("--"));
const flagValue = (name: string): string => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? "").trim() : "";
};

const notes = flagValue("--notes");
const nextFlag = flagValue("--next");

const bumpOnly = flags.has("--bump");
const noBuild = flags.has("--no-build");
const doCommit = flags.has("--commit");
const noNext = flags.has("--no-next");
const allowDowngrade = flags.has("--allow-downgrade");
const target = positional[0];

if (nextFlag && !/^\d+\.\d+\.\d+$/.test(nextFlag)) {
  fail(`--next 需为 x.y.z 形式（不带 v 前缀）：${nextFlag}`);
}
if (!bumpOnly && !target) {
  fail("请给出目标版本号，例如 `bun scripts/release.ts 0.2.0`；发布当前开发版号用 --bump");
}
if (target && !/^\d+\.\d+\.\d+$/.test(target)) {
  fail(`版本号需为 x.y.z 形式（不带 v 前缀）：${target}`);
}

// ------------------------------------------------------- 读两条版本线

interface Pkg {
  name: string;
  version: string;
  build?: number;
  [key: string]: unknown;
}
interface Manifest {
  version: string;
  build?: number;
  releasedAt?: string;
  url?: string;
  notes?: string;
}

const pkg = JSON.parse(readFileSync(PKG, "utf8")) as Pkg;
const manifest: Manifest = existsSync(MANIFEST)
  ? (JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest)
  : { version: "0.0.0", build: 0 };

/** 代码里的开发版号（下一个要发的版本） */
const devVersion = pkg.version;
/** 线上已发布版号：版本比较的基线，也是开发版可以「倒挂」的对象 */
const releasedVersion = String(manifest.version).replace(/^v/, "") || "0.0.0";
const releasedBuild = Number(manifest.build ?? 0);

const releaseVersion = bumpOnly || !target ? devVersion : target;
const releaseBuild = releasedBuild + 1;

/** 语义化版本比较：>0 表示 a 比 b 新 */
function compareVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

if (compareVersion(releaseVersion, releasedVersion) < 0) {
  if (!allowDowngrade) {
    fail(
      [
        `目标版本 ${releaseVersion} 低于线上清单 ${releasedVersion}，版本号只能前进。`,
        "  · 正常发版：把版本号定得比线上高（如 0.2.0）",
        "  · 确实要对外重新编号：加 --allow-downgrade（已装旧版客户端不会收到这次提示）",
      ].join("\n"),
    );
  }
  console.log(`!! 注意：${releaseVersion} 低于线上 ${releasedVersion}，按 --allow-downgrade 继续`);
}

const tag = `v${releaseVersion}`;
const releaseUrl = `https://gitee.com/${REPO}/releases/tag/${tag}`;
const today = new Date().toISOString().slice(0, 10);

console.log(`==> 代码开发版：${devVersion} (build ${Number(pkg.build ?? 0)})`);
console.log(`==> 线上已发布：${releasedVersion} (build ${releasedBuild})`);
console.log(`==> 本次发布：${releaseVersion} (build ${releaseBuild})`);

// ------------------------------------------------------------------ 写版本

function writePkg(version: string, build: number): void {
  const { name, version: _v, build: _b, ...rest } = pkg;
  writeFileSync(PKG, `${JSON.stringify({ name, version, build, ...rest }, null, 2)}\n`);
}

function writeTauriVersion(version: string): void {
  const conf = JSON.parse(readFileSync(TAURI_CONF, "utf8")) as { version?: string };
  conf.version = version;
  writeFileSync(TAURI_CONF, `${JSON.stringify(conf, null, 2)}\n`);
}

function writeCargoVersion(version: string): void {
  const cargo = readFileSync(CARGO, "utf8");
  if (!/^version = "[^"]*"/m.test(cargo)) {
    fail("Cargo.toml 里没找到 [package] 的 version 行");
  }
  writeFileSync(CARGO, cargo.replace(/^version = "[^"]*"/m, `version = "${version}"`));
}

writePkg(releaseVersion, releaseBuild);
writeTauriVersion(releaseVersion);
writeCargoVersion(releaseVersion);
console.log(`    已写入 ${PKG} / tauri.conf.json / Cargo.toml`);

// ------------------------------------------- 归档更新日志 + 生成本次说明

const UNRELEASED = /^##\s*\[?未发布\]?\s*$/m;

function cleanInline(line: string): string {
  return line
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .trim();
}

function clamp(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 把「未发布」段归档成 `## [版本] - 日期`，并在上方留一个空的「未发布」；返回归档正文 */
function rotateChangelog(version: string, date: string): string {
  if (!existsSync(CHANGELOG)) {
    console.log("    未找到 CHANGELOG.md，跳过归档");
    return "";
  }
  const text = readFileSync(CHANGELOG, "utf8");
  const hit = UNRELEASED.exec(text);
  if (!hit) {
    console.log("    CHANGELOG.md 里没有「未发布」段，跳过归档");
    return "";
  }

  const head = text.slice(0, hit.index);
  const rest = text.slice(hit.index + hit[0].length);
  const nextHeading = rest.search(/^##\s/m);
  const body = (nextHeading < 0 ? rest : rest.slice(0, nextHeading)).trim();
  const tail = nextHeading < 0 ? "" : rest.slice(nextHeading).trimStart();

  if (!body) {
    console.log("    「未发布」段为空，本次没有可归档的改动");
    return "";
  }

  const out = `${head}## [未发布]\n\n## [${version}] - ${date}\n\n${body}\n\n${tail}`;
  writeFileSync(CHANGELOG, out.endsWith("\n") ? out : `${out}\n`);
  console.log(`    已把「未发布」归档为 ${version}`);
  return body;
}

const archived = rotateChangelog(releaseVersion, today);

/** 默认说明取归档正文的首段（标题栏提示只有一行，别塞整份清单） */
function summarize(body: string): string {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const paragraph = lines.find(
    (line) => !line.startsWith("#") && !line.startsWith("**") && !/^[-*+]\s/.test(line),
  );
  if (paragraph) return clamp(cleanInline(paragraph), 90);
  const bullets = lines
    .filter((line) => /^[-*+]\s/.test(line))
    .slice(0, 2)
    .map(cleanInline);
  return bullets.length ? clamp(bullets.join("；"), 90) : "";
}

const manifestNotes = notes || summarize(archived) || "详见 CHANGELOG.md";

writeFileSync(
  MANIFEST,
  `${JSON.stringify(
    {
      version: releaseVersion,
      build: releaseBuild,
      releasedAt: today,
      url: releaseUrl,
      notes: manifestNotes,
    },
    null,
    2,
  )}\n`,
);
console.log(`    已写入 ${MANIFEST}`);
console.log(`    本次说明：${manifestNotes}`);

// ------------------------------------------------------------------ 打包

let sha256 = "";
let megabytes = "";

if (noBuild) {
  console.log("==> --no-build：跳过打包");
} else {
  console.log("==> 打包（仅裸 exe）");
  // 用当前 bun 可执行文件自己跑，避免 Windows 下再靠 PATH 找 bun
  const build = spawnSync(process.execPath, [join(ROOT, "scripts", "package.ts")], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (build.error) fail(`启动打包脚本失败：${build.error.message}`);
  if (build.status !== 0) fail("打包失败");

  if (!existsSync(EXE)) fail(`打包结束但没找到 ${EXE}`);
  const buf = readFileSync(EXE);
  sha256 = createHash("sha256").update(buf).digest("hex");
  megabytes = (statSync(EXE).size / 1024 / 1024).toFixed(1);
}

// ------------------------------------------------- 提交、标签、推送、迭代

function git(args: string[]): void {
  const r = spawnSync("git", args, { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) fail(`git ${args.join(" ")} 失败`);
}

/** 发版后代码里的版号：升次版本，且绝不低于当前的开发版号 */
function nextDevVersion(released: string): string {
  const [major, minor] = released.split(".").map(Number);
  const candidate = `${major}.${minor + 1}.0`;
  return compareVersion(candidate, devVersion) > 0 ? candidate : devVersion;
}

if (doCommit) {
  if (!sha256) {
    console.log("==> --commit 但没打包：仍会提交版本号改动");
  }
  git([
    "add",
    "package.json",
    "src-tauri/tauri.conf.json",
    "src-tauri/Cargo.toml",
    "src-tauri/Cargo.lock",
    "version.json",
    "CHANGELOG.md",
  ]);
  git(["commit", "-m", `chore(release): ${tag} build ${releaseBuild}`]);
  git(["tag", "-a", tag, "-m", `EnvManager ${tag}`]);
  git(["push", "origin", "master"]);
  git(["push", "origin", tag]);
  console.log(`==> 已提交、打标签 ${tag} 并推送到 origin`);

  // 发布提交里必须还是发布版号（标签指向的代码就是那一版），迭代开发版号放在紧随其后的
  // 独立提交，保证「标签 = 已发布内容」和「后续提交都属于下一版」同时成立。
  if (noNext) {
    console.log("==> --no-next：代码停留在发布版号，下次提交会继续写进已发布版本");
  } else {
    const next = nextFlag || nextDevVersion(releaseVersion);
    writePkg(next, releaseBuild);
    writeTauriVersion(next);
    writeCargoVersion(next);
    // 根包版本变了，Cargo.lock 里还记着发布版号；离线对齐一下，失败也不影响发版
    // （下一次构建前 cargo 自己也会修，但那样版本号会晚一个提交才一致）。
    spawnSync("cargo", ["update", "-p", pkg.name, "--offline"], {
      cwd: join(ROOT, "src-tauri"),
      stdio: "ignore",
    });
    // version.json 不动：它记录的是「已发布」的那一版，用户端只认它
    git([
      "add",
      "package.json",
      "src-tauri/tauri.conf.json",
      "src-tauri/Cargo.toml",
      "src-tauri/Cargo.lock",
    ]);
    git(["commit", "-m", `chore: 开发版号迭代到 ${next}`]);
    git(["push", "origin", "master"]);
    console.log(`==> 代码开发版号已迭代到 ${next}（version.json 仍为 ${releaseVersion}）`);
  }
}

// -------------------------------------------------------------- 发行说明

console.log();
console.log("================ Gitee 发行版要填的内容 ================");
console.log(`标签：${tag}`);
console.log(`标题：EnvManager ${tag}`);
console.log(`说明：${manifestNotes}`);
console.log(`更新日志：CHANGELOG.md → ${tag}`);
console.log();
if (sha256) {
  console.log(`附件：dist-release/EnvManager.exe（${megabytes} MB）`);
  console.log(`SHA256：${sha256}`);
} else {
  console.log("附件：dist-release/EnvManager.exe（本次未打包，需另行 bun run package）");
}
console.log();
console.log("绿色版用法：下载后直接替换旧的 EnvManager.exe，配置不受影响。");
console.log(`发行版地址：${releaseUrl}`);
console.log("=======================================================");
console.log();
console.log("下一步：");
console.log(
  "  1. bun scripts/gitee-release.ts   建发行版并上传 exe（说明取自 CHANGELOG 对应版本段）",
);
console.log(
  `  2. 确认 version.json 已推上 master：https://gitee.com/${REPO}/raw/master/version.json`,
);
console.log("  3. 用上一版客户端启动，确认标题栏出现升级提示");
