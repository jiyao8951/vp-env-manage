# 发版手册

EnvManager 的发版流程。本文既是**人看的操作说明**，也是**AI 执行器可照做的运行手册**：每步都有命令、期望输出和停止条件。

> **适用范围：只在确实要发版时执行本文。**
>
> - 日常的修复 / 功能 / 文档改动：直接 `commit` + `push`，**不要**动版本号、不要跑 `scripts/release.ts`、不要打标签、不要建发行版。
> - 只有人说「发版 / 发布 / 打个新版本 / 上传发行版」时才进入本文流程；语义不清先问，不要自行升版本。
> - 版本号有两条线：**代码里的开发版号**指向「下一个要发的版本」，**`version.json`** 记录「已经发出去的那一版」。发版脚本在一处同时处理两者，所以任何一次普通 `commit` 都不该出现版本号改动。
> - 每次用户能感知的改动都要写进 `CHANGELOG.md` 的「未发布」段；发版时脚本把它归档成版本段，发行版说明也从这里取。

> 给 AI 执行器：按顺序执行，每步比对「期望」；命中「停止条件」就停下把情况报给人，不要自行绕路。不要手改 `package.json` / `tauri.conf.json` / `Cargo.toml` / `version.json` 里的版本号，它们是脚本的管辖范围。

---

## 0. 一页速览

| 步骤                         | 命令                                     | 产物                                          |
| ---------------------------- | ---------------------------------------- | --------------------------------------------- |
| 1 前置检查                   | 见 §1（只读）                            | 确认分支、工作区、网络                        |
| 2 定版本号                   | 见 §2 决策表                             | —                                             |
| 3 改版本 + 打包 + 提交       | `bun scripts/release.ts 0.2.0 --commit`  | `dist-release/EnvManager.exe`、版本提交与标签 |
| 4 自检                       | 见 §4                                    | 版本号四处一致、exe 可启动                    |
| 5 推送（已由 --commit 完成） | `git push origin master --follow-tags`   | Gitee 上有 tag 和新的 `version.json`          |
| 6 建发行版 + 传附件          | `bun scripts/gitee-release.ts`（或网页） | Gitee Releases 页面                           |
| 7 发布后核对                 | 见 §7                                    | 用户端能检测到更新                            |

`--commit` 会连做 3、5 两步，并顺手把开发版号迭代到下一版；不发版时不要用它。

---

## 1. 前置检查（只读，不改任何东西）

```bash
git branch --show-current          # 期望：master
git status --short                 # 期望：干净，或只有本次要发的改动
git log --oneline -1               # 记下当前 HEAD，出问题好回退
cat package.json | head -4         # 记下当前 version / build
curl -sS -o /dev/null -w "%{http_code}\n" \
  https://gitee.com/jiyao9385/env-manager/raw/master/version.json   # 期望：200
```

**停止条件（任一命中就先问人）**

- 当前分支不是 `master`
- 工作区里有与本次发版无关的未提交改动
- 本地落后于远端：`git fetch origin && git status -sb` 显示 `behind`
- 第 4 条返回 `404`（`version.json` 丢了，先补上再发版）

环境要求：`bun`、`cargo`（MSVC 工具链）、`node_modules` 已安装（`bun install` / `vp install`）。

---

## 2. 决定版本号

先看两个数字：

```bash
grep -m1 '"version"' package.json          # 代码开发版号：下一个要发的版本
cat version.json                           # 线上已发布：用户端检测的唯一依据
```

| 场景                                     | 做法                        | 例子                           |
| ---------------------------------------- | --------------------------- | ------------------------------ |
| 发布当前开发版号（常规）                 | `--bump`                    | 代码 0.2.0 → 发布 0.2.0        |
| 换一个版本号发（临时调整命名）           | 显式给版本号                | `bun scripts/release.ts 0.2.0` |
| 同一个版本重新构建（改打包参数、修文案） | 同 `--bump`，build 自动 +1  | 0.2.0 build 2                  |
| 对外重新编号（极少用）                   | `--allow-downgrade`，会告警 | 0.1.0 覆盖内部试构建的 0.2.x   |

规则：

- 比较基线是 **`version.json`**（线上已发布），不是 `package.json`。开发版号本来就高于线上，属于正常状态；只有低于 `version.json` 才需要 `--allow-downgrade`。
- 发布后脚本自动把代码里的开发版号迭代到 **下一版（升次版本）**，`version.json` 保持在刚发布的版本。想指定别的下一版用 `--next 0.3.0`，不想迭代用 `--no-next`（不推荐）。
- 标签格式固定 `v<version>`（如 `v0.1.0`），与 `version.json` 里的 `url` 一一对应。
- `build` 单调递增，是「内部版本号」；用户端 semver 相同时靠它判断有没有更新的构建。它由脚本用 `version.json` 的 build +1 得出。

## 3. 改版本号 + 归档日志 + 打包

```bash
bun scripts/release.ts --bump --commit      # 常规发版（发布代码里的开发版号）
bun scripts/release.ts 0.2.0 --commit       # 显式指定版本号
bun scripts/release.ts --bump --no-build    # 只改版本号与清单，不打包
```

脚本做的事（顺序固定）：

1. 读两条线：`package.json` 的开发版号、`version.json` 的已发布版本
2. 改 `package.json`（`version` + `build`）、`src-tauri/tauri.conf.json`（`version`）、`src-tauri/Cargo.toml`（`version`）
3. 把 `CHANGELOG.md` 的「未发布」段归档成 `## [<version>] - <日期>`，并在上方留一个空的「未发布」；归档正文的首段成为 `version.json` 的 `notes`
4. 写 `version.json`（`version` / `build` / `releasedAt` / `url` / `notes`）
5. 跑 `scripts/package.ts`：`tauri build --no-bundle` → 复制为 `dist-release/EnvManager.exe`
6. `--commit` 时：提交（含 `CHANGELOG.md`、`Cargo.lock`）→ 打标签 `v<version>` → 推 `master` 与标签
7. 紧接着再提交一次「开发版号迭代到 <下一版>」并推送：只改三个代码侧版本号，**不动 `version.json`**

**期望输出**（关键行）：

```
==> 代码开发版：0.1.0 (build 2)
==> 线上已发布：0.1.0 (build 1)
==> 本次发布：0.2.0 (build 2)
    已写入 .../package.json / tauri.conf.json / Cargo.toml
    已把「未发布」归档为 0.2.0
    已写入 .../version.json
==> 打包（仅裸 exe）
==> 完成：.../dist-release/EnvManager.exe（5.6 MB）
==> 已提交、打标签 v0.2.0 并推送到 origin
==> 代码开发版号已迭代到 0.3.0（version.json 仍为 0.2.0）
```

耗时：前端 + Rust 增量约 1.5 分钟；首次冷构建 5 分钟以上。改 `Cargo.toml` 的 `version` 会触发本 crate 重编译，属正常。

**停止条件**：出现 `!! 打包失败` 或 `可执行文件异常`。Rust 编译报错时不要改源码绕过去，先看错误；`custom-protocol` 与 `indexmap` 两个已知上游问题见 `README.md`「已知上游问题」。

---

## 4. 自检

```bash
# ① 代码侧三个版本号必须一致，且等于「下一版」（发布后自动迭代过）
grep -m1 '"version"' package.json
grep -m1 '"version"' src-tauri/tauri.conf.json
grep -m1 '^version' src-tauri/Cargo.toml

# ② 线上清单必须是「刚刚发布的那一版」，且 build 比上一版大
cat version.json

# ③ 发布提交里的版号是发布版，不是开发版（标签指向的代码就是那一版）
git show v0.2.0:package.json | grep -m1 '"version"'

# ④ 产物存在且体积正常（本项目约 5.8 MB，低于 1 MB 说明构建异常）
ls -l dist-release/EnvManager.exe
sha256sum dist-release/EnvManager.exe
```

三条都对上，就至少完成了「脚本层」自检：**代码侧一致且指向下一版**、**清单指向已发布版**、**标签指向已发布版**。

**能启动才算真的发版（推荐 30 秒做一次）**：双击 `dist-release/EnvManager.exe` → 进「设置」页 → 关于卡应显示 `v<本次发布版本>` 与 `build <本次 build>`（exe 是在迭代开发版号之前打出来的，所以显示的是发布版，不是开发版）。确认后关闭。

**能启动才算真的发版（推荐 30 秒做一次）**：双击 `dist-release/EnvManager.exe` → 进「设置」页 → 关于卡应显示 `v<新版本>` 与 `build <新 build>`。确认后关闭。

> AI 执行器无 GUI 时可用 CDP 校验（本仓库实践过）：
> `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333 ./dist-release/EnvManager.exe` 后台启动，再 `curl http://127.0.0.1:9333/json/list` 拿 `webSocketDebuggerUrl`，对页面执行 `window.__TAURI_INTERNALS__.invoke('app_version')`，期望返回 `{"version":"<新版本>","build":<新 build>}`。

---

## 5. 提交、打标签、推送

用 `--commit` 时这步已经做完，本仓库会多出两个提交：

| 提交                                    | 内容                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| `chore(release): v0.2.0 build 2` + 标签 | 发布版号（四处一致）、归档后的 `CHANGELOG.md`、`Cargo.lock`；标签指向这里         |
| `chore: 开发版号迭代到 0.3.0`           | 只改 `package.json` / `tauri.conf.json` / `Cargo.toml`，`version.json` 保持 0.2.0 |

没加 `--commit` 时手动补：

```bash
git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock version.json CHANGELOG.md
git commit -m "chore(release): v0.2.0 build 2"
git tag -a v0.2.0 -m "EnvManager v0.2.0"
git push origin master
git push origin v0.2.0
```

**关键**：`version.json` 必须推到 `master`。用户端的更新检测读的就是 `https://gitee.com/jiyao9385/env-manager/raw/master/version.json`，没推上去 = 所有人静默检测失败（应用不会报错，只是永远不提示升级）。

**停止条件**：`pre-push` 钩子（`vp check`）失败 → 修好再提交，不要 `--no-verify`。禁止 `push --force` 已推送的 `master`。

---

## 6. 创建 Gitee 发行版 + 上传附件

### 先弄清客户端是怎么找到文件的

客户端**不看** Gitee 的发行版列表，也不调发行版 API。它只读一个文件，顺着三层跳转：

```
① version.json（master 分支根目录）
   { version, build, notes, url }          ← 脚本生成，url 就是 ③
        │  比对 version/build 是否比本机新
        ▼
② 标题栏出现「vX.Y.Z 可升级」，点击 open_url(url)
        ▼
③ https://gitee.com/jiyao9385/env-manager/releases/tag/vX.Y.Z
        │  这个页面的附件就是 ④
        ▼
④ EnvManager.exe  ← scripts/package.ts 的产物，由本节的脚本上传
```

由此推出三条硬约束：

- **附件名固定** `EnvManager.exe`（用户下载后直接替换旧 exe，无安装步骤）；
- **标签必须等于 `version.json` 里的 `vX.Y.Z`**，`v` 前缀不能丢、不能变，否则点开是 404 页；
- **只需要传一个文件**：`dist-release/EnvManager.exe`。每次打包都会清空重建 `dist-release/`，所以里面的就是本次构建，`sha256` 与发行说明里的值一一对应。

还有一条容易踩的：**删掉发行版不会撤销提示**。提示只由 `version.json` 决定，删发行版等于把链接指向空气，必须按 §8「撤回一个已发布的版本」先退公告。

### 上传：打包产物已在本地，用命令传即可

不需要在网页点选上传。`scripts/package.ts` 跑完 `dist-release/EnvManager.exe` 就位，接着：

```bash
bun scripts/gitee-release.ts   # 令牌从 ~/.gitee-token 读，见下方「方式 A」
```

脚本从 `version.json` 读版本号（决定 `tag` / 标题 / 说明），从 `dist-release/EnvManager.exe` 读文件本体，现算 SHA256，然后建发行版 + 传附件 + 回读线上清单核对。**版本号和文件都不需要你手填**，唯一要确认的是「本地 `version.json` 与 `dist-release/` 是同一次构建」（第 3 步一条命令跑完，天然一致；若中途单独重打过包，重跑一次 `release.ts --bump` 更稳）。

### 方式 A：脚本（推荐，无需点网页）

1. 取令牌：<https://gitee.com/profile/personal_access_tokens> → 生成新令牌，勾选 `projects`（无需仓库全部权限）
2. 把令牌存到**仓库外**的文件里，一次性配置，之后不用再贴令牌：

```bash
# Windows: C:\Users\<你>\.gitee-token      macOS/Linux: ~/.gitee-token
# 文件内容就一行令牌，允许 # 开头的备注行
```

3. 执行：

```bash
bun scripts/gitee-release.ts             # 自动从 ~/.gitee-token 取令牌
bun scripts/gitee-release.ts --dry-run   # 先看要发什么，不发请求
```

脚本行为：

- `tag` 已有发行版 → **复用**，不重复创建；没有 → `POST /repos/{owner}/{repo}/releases`（带必填的 `target_commitish=master`）
- 自动生成发行说明（版本、说明、附件名、体积、SHA256）并 `POST .../releases/{id}/attach_files` 上传 `EnvManager.exe`
- 上传后回读线上 `version.json`，与本地对比 `version` / `build`，不一致会明确警告
- 令牌来源优先级：`GITEE_TOKEN` → `GITEE_ACCESS_TOKEN` → `~/.gitee-token`；运行时会打印用了哪一个（不打印令牌本身）

**停止条件**：`创建发行版失败`（多为令牌权限不足或已失效）或 `上传附件失败`（多为同一发行版已有同名附件 → 到网页删掉旧附件再跑）。

> 令牌安全：`~/.gitee-token` 不在仓库内，git 永远看不到它；但仍属于「能改仓库」的凭据，不要贴到聊天、issue、日志里。一旦在不受控的地方暴露过（比如发给了别人、写进了共享文档），立刻到令牌页面撤销并重新生成——撤销只影响 Gitee API，不影响 `git push`（后者用的是系统的 Git 凭据管理器，与此令牌无关）。

### 方式 B：网页手动

仓库 →「发行版」→ 创建发行版，按下表填写（`bun scripts/gitee-release.ts --dry-run` 会把这几项打印出来）：

| 字段 | 值                                              |
| ---- | ----------------------------------------------- |
| 标签 | `v0.2.1`（必须与 `version.json` 的 `url` 一致） |
| 标题 | `EnvManager v0.2.1`                             |
| 说明 | 本次改动；末尾附 `SHA256：<sha256sum 输出>`     |
| 附件 | `dist-release/EnvManager.exe`                   |

注意：Gitee 上「有 tag」≠「有发行版」，只推 tag 不会出现下载页。

### 顺序：先建发行版还是先推 version.json？

本文默认顺序是「先推代码与标签（§5）→ 再建发行版（§6）」。这中间有 1–3 分钟的窗口：`version.json` 已生效、发行版页还没建好，此时启动客户端的用户会看到升级提示却点开 404。客户端只在启动时检查一次，实际很难命中。

想彻底消掉这个窗口，把 `version.json` 留到最后单独提交：

```bash
# 打包后先推其余改动与标签，此时线上清单仍是旧版本
git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
git commit -m "chore(release): v0.2.1 build 2"
git tag -a v0.2.1 -m "EnvManager v0.2.1" && git push origin master v0.2.1
# 建发行版 + 传附件（此时 tag 已存在，脚本直接复用）
GITEE_TOKEN=xxx bun scripts/gitee-release.ts
# 最后才让清单生效
git add version.json && git commit -m "chore(release): bump manifest" && git push
```

顺序颠倒也行（先建发行版、后推代码），前提是 tag 已推送，脚本会复用而不重复创建。走零窗口流程时不要用 `release.ts --commit`（它会把 `version.json` 一起提交）。

---

## 7. 发布后核对

```bash
# 线上清单是否已是新版本
curl -s "https://gitee.com/jiyao9385/env-manager/raw/master/version.json?t=$(date +%s)"
# 发行版页是否可访问（浏览器打开确认附件能下载）
```

> **注意 Gitee 的 raw 缓存**：`raw/` 地址返回 302 跳到 `raw.giteeusercontent.com`，内容缓存约 **30–60 秒**，加时间戳**绕不过**（实测）。推送 `version.json` 后立刻检查可能还是旧内容，等一分钟再看；客户端本身不受影响——下次启动时拿到的就是新的。

验收标准：

- 线上 `version.json` 的 `version` / `build` 等于本次发布版（与本机 `package.json` 不同是正常的：后者已经是下一版）
- `CHANGELOG.md` 里出现了 `## [本次版本] - 日期`，且「未发布」段已清空
- 发行版页能看到 `EnvManager.exe` 附件，下载后双击能启动，关于卡显示本次版本
- 用上一版客户端启动 → 标题栏右侧出现 `vX.Y.Z 可升级` 胶囊，点击打开的就是这个发行版页

> 只有 `0.1.0` 及以后的版本内置了更新检测；更早的构建永远不会提示，属已知情况。

---

## 8. 回滚

| 要回滚什么   | 做法                                                                                                                                                                                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 只撤回发行版 | **必须先退公告**（见下），否则客户端继续提示、点开 404；然后网页删除该发行版，或 `DELETE /repos/{owner}/{repo}/releases/{id}`（带 `access_token`）；需要时再 `git push --delete origin vX.Y.Z` 删标签，并 `git tag -d vX.Y.Z` 删本地标签（否则下次 `push --tags` 会复活它） |
| 代码         | `git revert <commit>`（`master` 已推送，**不要** `reset --hard` + 强推）                                                                                                                                                                                                    |
| 发错版本号   | 不要降低 `version`/`build`——直接发一个更高的 `build`（`--bump`）覆盖，客户端只认「更新」                                                                                                                                                                                    |

### 撤回一个已发布的版本（取消公告）

**删发行版 ≠ 撤销提示**。客户端只读 `version.json`，不看发行版列表；只要清单还写着「有新版本」，旧客户端就会一直提示，点开却是被删掉的页面（404）。

正确顺序（三步，缺一不可）：

```bash
# 1. 把公告退回上一个线上版本（拿发版提交的父提交里的清单，避免手写出错）
git checkout <发版提交>~1 -- version.json    # 例：git checkout 0d6eab4~1 -- version.json
cat version.json                             # 确认 version/build/url 都回到上一版
git commit -m "revert(release): 撤回 vX.Y.Z" && git push origin master

# 2. 删本地 + 远端标签（远端已删就只删本地，防止 push --tags 复活）
git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z

# 3. 删发行版（网页或 API）
curl -X DELETE "https://gitee.com/api/v5/repos/{owner}/{repo}/releases/{id}?access_token=$GITEE_TOKEN"
```

等 30–60 秒（raw 缓存）后核对：`curl -sL ".../raw/master/version.json?t=$(date +%s)"` 应回到旧版本；再用旧客户端启动，标题栏应不再提示。

> 本地 `package.json` 的 `version`/`build` **不要**跟着退回（版本号只前进）。发布后它本来就已经是下一版，比线上公告新属于正常状态；下次发版用 `--bump` 重新公告，或直接发显式指定的更高版本号。

---

## 9. 常见错误对照

| 现象                                 | 原因                                                                | 处理                                                             |
| ------------------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 发版后本地 `version` 比线上高        | 正常：开发版号已自动迭代到下一版                                    | 不用处理，这正是「提交都属于下一版」的保证                       |
| ------------------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 用户端一直不提示升级                 | `version.json` 没推到 `master`；或 `build` 没变大；或客户端 < 0.2.0 | 核对 §7；必要时 `--bump` 重发                                    |
| 刚发完版点「检查更新」还是旧版本     | Gitee 对 `raw/` 内容缓存 30–60 秒                                   | 等一分钟再查；客户端下次启动即正常                               |
| 提示了但点开是旧页面                 | `version.json` 的 `url` 没指向 `releases/tag/v<version>`            | 手改 `version.json` 的 `url` 后重推                              |
| 删了发行版，客户端还在提示、点开 404 | 只删了发行版，`version.json` 仍写着该版本                           | 按 §8 撤回公告（撤清单 → 删标签 → 删发行版）                     |
| `target_commitish is missing`        | 手动调 API 时漏了必填参数                                           | 用 `scripts/gitee-release.ts`                                    |
| `上传附件失败（HTTP 400）`           | 同一发行版已有同名附件                                              | 网页删除旧附件后重跑                                             |
| `创建发行版失败（HTTP 401/403）`     | 令牌缺失、没勾 `projects`、或已被撤销/过期                          | 重新生成令牌并更新 `~/.gitee-token`                              |
| 打包后窗口一片空白                   | `custom-protocol` feature 被删，`dist/` 没嵌进 exe                  | 恢复 `src-tauri/Cargo.toml` 的 feature（见 README）              |
| 编译报 `IndexMap` 泛型错误           | 上游 `schemars` 的 `indexmap` feature 问题                          | 见 README「已知上游问题」                                        |
| 替换 exe 提示占用                    | 旧进程还在跑                                                        | 先退出 EnvManager 再替换；`scripts/package.ts` 会自动 `taskkill` |
| Windows 提示"未知发布者"             | 绿色版无代码签名                                                    | 预期行为，说明中注明                                             |

---

## 10. 给 AI 的提示词模板

把下面这段直接粘给 AI 工具（CodeBuddy / Claude Code / Cursor 等）：

```
按 docs/release.md 给 EnvManager 发版，发布当前开发版号（--bump）。
注意：只有这次是发版；平时改代码直接 commit+push，不要动版本号、不要打标签、不要建发行版。
先把 CHANGELOG.md 的「未发布」段补全并给我看一眼，再执行第 1 步前置检查；
确认后执行第 3（bun scripts/release.ts --bump --commit，含开发版号迭代）、4、6（先 --dry-run）、7 步。
每一步贴出关键命令输出；打包失败、版本号不一致、推送被拒时立即停下说明原因，不要自行改代码或强推。
令牌从 ~/.gitee-token 读，不要写进任何文件、不要贴进对话。
```

---

## 附录：唯一事实源与相关文件

| 内容           | 唯一位置                                                                            | 谁维护                                      |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------------------------- |
| 面向用户的改动 | `CHANGELOG.md`（「未发布」段累积，发版归档成版本段）                                | 人／AI 手写，`scripts/release.ts` 归档      |
| 对外版本号     | `package.json` → `version`（同步到 `tauri.conf.json`、`Cargo.toml`）                | `scripts/release.ts`                        |
| 内部版本号     | `package.json` → `build`（同步到 `version.json`，编译期注入 Rust）                  | `scripts/release.ts` + `src-tauri/build.rs` |
| 用户端检测数据 | `version.json`（仓库根，master 分支）                                               | `scripts/release.ts`                        |
| 检测地址常量   | `src-tauri/src/update.rs` → `MANIFEST_URL`                                          | 手改（换仓库时）                            |
| 仓库/分支常量  | `scripts/release.ts` → `REPO`、`scripts/gitee-release.ts` → `OWNER`/`REPO`/`BRANCH` | 手改（换仓库时）                            |

其它相关：`README.md` §版本与发版（概览）、`scripts/package.ts`（打包实现）、`src/lib/update.ts`（前端判断逻辑）。

### 换仓库 / 首次发版要做的三件事

1. 改常量（三处，必须指向同一个仓库和分支）：`src-tauri/src/update.rs` → `MANIFEST_URL`、`scripts/release.ts` → `REPO`、`scripts/gitee-release.ts` → `OWNER` / `REPO` / `BRANCH`
2. 仓库须为**公开**（未登录的客户端要能读到 `version.json` 和发行版），默认分支与 `BRANCH` 一致
3. 先把 `version.json` 推到该分支，再让用户装第一个带检测能力的版本；此前的版本不会提示更新
