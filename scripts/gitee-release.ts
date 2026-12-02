#!/usr/bin/env bun
// 用 Gitee OpenAPI 创建发行版并上传 exe，替代网页点选
//
// 用法：
//   GITEE_TOKEN=xxxx bun scripts/gitee-release.ts            # 创建（或复用）发行版并上传附件
//   bun scripts/gitee-release.ts                             # 本机 ~/.gitee-token 里放了令牌时可直接跑
//   GITEE_TOKEN=xxxx bun scripts/gitee-release.ts --dry-run  # 只打印将提交的内容，不发请求
//
// 令牌获取：Gitee → 设置 → 私人令牌 → 生成新令牌，勾选 projects 即可（无需仓库全部权限）。
// 令牌来源优先级：环境变量 GITEE_TOKEN → GITEE_ACCESS_TOKEN → 用户目录下的 .gitee-token 文件。
// 该文件放在仓库之外（如 C:\Users\<你>\.gitee-token），不会被 git 跟踪，也不要写进任何配置。
// 缺令牌会直接报错退出，不会静默跳过。

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const MANIFEST = join(ROOT, "version.json");
const EXE = join(ROOT, "dist-release", "EnvManager.exe");

/** 与 src-tauri/src/update.rs 的 MANIFEST_URL、scripts/release.ts 的 REPO 保持一致 */
const OWNER = "jiyao9385";
const REPO = "env-manager";
const BRANCH = "master";
const API = `https://gitee.com/api/v5/repos/${OWNER}/${REPO}`;

const dryRun = process.argv.includes("--dry-run");

/** 用户目录下的本地令牌文件（仓库外，不会被提交，也不随项目分发） */
const TOKEN_FILE = join(homedir(), ".gitee-token");

/**
 * 令牌优先级：GITEE_TOKEN → GITEE_ACCESS_TOKEN → ~/.gitee-token。
 * 后两者是为了「不用在终端/对话里贴令牌」：文件放仓库外，git 永远看不到它。
 */
function resolveToken(): { value: string; from: string } {
  for (const key of ["GITEE_TOKEN", "GITEE_ACCESS_TOKEN"]) {
    const v = (process.env[key] ?? "").trim();
    if (v) return { value: v, from: `环境变量 ${key}` };
  }
  if (existsSync(TOKEN_FILE)) {
    // 允许文件里有注释和空行，方便自己备注令牌用途/有效期
    const v = readFileSync(TOKEN_FILE, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .join("");
    if (v) return { value: v, from: TOKEN_FILE };
  }
  return { value: "", from: "" };
}

const { value: token, from: tokenFrom } = resolveToken();

function fail(message: string): never {
  console.error(`!! ${message}`);
  process.exit(1);
}

// ------------------------------------------------------------ 读取本地产物

if (!existsSync(MANIFEST)) fail(`缺少 ${MANIFEST}，先跑 bun scripts/release.ts`);
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as {
  version: string;
  build: number;
  notes: string;
  url: string;
};
const version = manifest.version.trim().replace(/^v/, "");
const tag = `v${version}`;

if (!existsSync(EXE)) {
  fail(`缺少 ${EXE}，先跑 bun run package`);
}
const size = statSync(EXE).size;
if (size < 1_000_000) fail(`可执行文件异常（${size} 字节）`);
const sha256 = createHash("sha256").update(readFileSync(EXE)).digest("hex");
const megabytes = (size / 1024 / 1024).toFixed(1);

// ---------------------------------------------------------------- 发行说明

/**
 * 取 CHANGELOG 里对应版本的段落作为发行说明正文。
 * 版本段由 release.ts 归档生成，标题形如 `## [0.1.0] - 2026-11-27`；
 * 取不到时退回 version.json 的 notes（只够一行，别指望它讲清楚）。
 */
function changelogSection(wanted: string): string {
  const file = join(ROOT, "CHANGELOG.md");
  if (!existsSync(file)) return "";
  const text = readFileSync(file, "utf8");
  const heading = new RegExp(`^##\\s*\\[?v?${wanted.replace(/\./g, "\\.")}\\]?[^\\n]*$`, "m");
  const hit = heading.exec(text);
  if (!hit) return "";
  const rest = text.slice(hit.index + hit[0].length);
  const next = rest.search(/^##\s/m);
  return (next < 0 ? rest : rest.slice(0, next)).trim();
}

const section = changelogSection(version);

const body = [
  `## EnvManager ${tag}`,
  "",
  section || manifest.notes?.trim() || "本次发布未填写说明。",
  "",
  "### 下载",
  "",
  `- **EnvManager.exe**（${megabytes} MB，绿色免安装）`,
  `- SHA256：\`${sha256}\``,
  "",
  "双击即用，仅依赖系统自带的 WebView2 运行时。已装旧版直接替换 exe，配置不受影响。",
  "",
  `> 内部版本 build ${manifest.build}；应用启动时会自动检查本页版本，标题栏出现提示即表示可升级。`,
].join("\n");

console.log(`==> 目标：${OWNER}/${REPO} ${tag}（build ${manifest.build}）`);
console.log(`    附件：${EXE}（${megabytes} MB）`);
console.log(`    SHA256：${sha256}`);

if (dryRun) {
  console.log();
  console.log("---- 将发送到 POST " + API + "/releases ----");
  console.log(`tag_name: ${tag}`);
  console.log(`name: EnvManager ${tag}`);
  console.log(`target_commitish: ${BRANCH}`);
  console.log(`prerelease: false`);
  console.log("body:");
  console.log(body);
  console.log("---- dry-run 结束，未发送任何请求 ----");
  process.exit(0);
}

if (!token) {
  fail(
    [
      "找不到 Gitee 令牌，无法创建发行版。",
      "  · 获取：https://gitee.com/profile/personal_access_tokens（勾选 projects）",
      `  · 推荐：把令牌写进 ${TOKEN_FILE}（仓库外，一行即可），之后直接跑本脚本`,
      "  · 或临时：GITEE_TOKEN=你的令牌 bun scripts/gitee-release.ts",
      "  · 或不用令牌，直接到网页手动创建发行版（见 docs/release.md 方式 B）",
    ].join("\n"),
  );
}
console.log(`    令牌来源：${tokenFrom}`);

// ------------------------------------------------------------------ 请求

async function api<T>(
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; data: T | null; raw: string }> {
  const res = await fetch(`${API}${path}`, init);
  const raw = await res.text();
  let data: T | null = null;
  try {
    data = raw ? (JSON.parse(raw) as T) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data, raw };
}

interface Release {
  id: number;
  tag_name: string;
  name: string;
}

// 1) tag 对应的发行版是否已存在（Gitee 的 tag ≠ 发行版，必须查一次）
console.log("==> 查询是否已有同名发行版");
const list = await api<Release[]>(
  `/releases?access_token=${encodeURIComponent(token)}&page=1&per_page=100`,
);
if (!list.ok) fail(`查询发行版失败（HTTP ${list.status}）：${list.raw.slice(0, 300)}`);
let release = (list.data ?? []).find((r) => r.tag_name === tag) ?? null;

if (release) {
  console.log(`    已存在：${release.name}（id=${release.id}），复用，不再重复创建`);
} else {
  console.log("    未找到，准备创建");
  const created = await api<Release>("/releases", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      access_token: token,
      tag_name: tag,
      name: `EnvManager ${tag}`,
      body,
      // 必填：不传会返回 {"messages":["target_commitish is missing"]}
      target_commitish: BRANCH,
      prerelease: false,
    }),
  });
  if (!created.ok || !created.data?.id) {
    fail(`创建发行版失败（HTTP ${created.status}）：${created.raw.slice(0, 300)}`);
  }
  release = created.data;
  console.log(`    已创建 id=${release.id}`);
}

// 2) 上传 exe
console.log("==> 上传附件 EnvManager.exe");
const form = new FormData();
form.set("access_token", token);
// 用 Response 包一层拿 Blob，避免依赖 Bun 全局类型（本项目未装 @types/bun）
const blob = await new Response(readFileSync(EXE)).blob();
form.set("file", new File([blob], "EnvManager.exe", { type: "application/octet-stream" }));
const uploaded = await api<{ browser_download_url?: string; name?: string }>(
  `/releases/${release.id}/attach_files`,
  { method: "POST", body: form },
);
if (!uploaded.ok) {
  fail(
    [
      `上传附件失败（HTTP ${uploaded.status}）：${uploaded.raw.slice(0, 300)}`,
      "  常见原因：同一发行版已有同名附件。到发行版页面删掉旧的 EnvManager.exe 再重试。",
    ].join("\n"),
  );
}

// 3) 校验线上清单与本地一致——用户端的检测读的就是这个文件
console.log("==> 校验线上 version.json（需已推送到 master）");
const stamp = Math.floor(Date.now() / 1000);
const rawUrl = `https://gitee.com/${OWNER}/${REPO}/raw/${BRANCH}/version.json?t=${stamp}`;
try {
  const res = await fetch(rawUrl);
  if (!res.ok) {
    console.log(`    !! 取不到 ${rawUrl}（HTTP ${res.status}）：version.json 还没推到 ${BRANCH}`);
  } else {
    const remote = (await res.json()) as { version?: string; build?: number };
    const same =
      String(remote.version).replace(/^v/, "") === version &&
      Number(remote.build) === manifest.build;
    if (same) {
      console.log(`    一致：v${remote.version} build ${remote.build}`);
    } else {
      console.log(
        `    !! 不一致：线上 v${remote.version} build ${remote.build}，本地 v${version} build ${manifest.build}`,
      );
      console.log(`       用户端检测读的是线上文件，先把 version.json 推到 ${BRANCH} 再发公告。`);
    }
  }
} catch (e) {
  console.log(`    !! 校验失败（不影响发行版）：${e instanceof Error ? e.message : String(e)}`);
}

console.log();
console.log(`==> 完成：https://gitee.com/${OWNER}/${REPO}/releases/tag/${tag}`);
console.log("    version.json 已同步到 master 后，旧版客户端下次启动即可看到升级提示。");
