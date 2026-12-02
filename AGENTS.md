<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

# EnvManager 项目约定（AI 必读）

EnvManager 是 Tauri 2 桌面应用：前端 React 19 + TypeScript，后端 Rust（`src-tauri/`），只发**绿色单 exe**（`bun run package` → `dist-release/EnvManager.exe`），不做安装包。

## 版本与更新日志

版本号有两条线，不要混：

| 线           | 落点                                                        | 含义                                           |
| ------------ | ----------------------------------------------------------- | ---------------------------------------------- |
| **开发版号** | `package.json` / `src-tauri/tauri.conf.json` / `Cargo.toml` | 代码当前属于「下一个要发的版本」，永远指向未来 |
| **线上清单** | `version.json`（`version` + `build`）                       | 已经发出去的那一版，已装客户端检测更新只读它   |

因此正常提交时**不要动版本号**：发版脚本已经把开发版号推到下一版，你提交的功能天然属于下一版。

**更新日志**：`CHANGELOG.md` 是面向用户的唯一改动记录。

- 任何用户能感知的改动（新增功能、行为变化、修复）都要在 `## [未发布]` 下追加一条，按 `新增 / 变更 / 修复 / 移除` 归类；纯内部重构、格式化、依赖升级可以只写进提交信息。
- 不要手写新的版本段标题，也不要改已归档的版本段——发版时 `scripts/release.ts` 会把「未发布」整段归档成 `## [x.y.z] - 日期`。

## 发版

> **只有用户明确说要发版**（“发版 / 发布 / 打个新版本 / release / 上传发行版”）时才走发版流程。语义不清先问一句，不要自作主张升版本。

**发版前先读 [docs/release.md](docs/release.md)**，按其中的步骤执行（前置检查 → 版本号决策 → `bun scripts/release.ts` → 自检 → 推送 → 创建 Gitee 发行版 → 发布后核对）。文档给出每步的命令、期望输出和停止条件，可直接照做。

一次发版只跑一条命令即可（版本号、更新日志、打包、提交、标签、推送、开发版迭代都在里面）：

```bash
bun scripts/release.ts 0.2.0 --commit     # 发布当前开发版号用 --bump
bun scripts/gitee-release.ts              # 建发行版 + 上传 exe（说明取自 CHANGELOG）
```

硬性约束：

- 四处版本号（`package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` / `version.json`）**只能由 `scripts/release.ts` 改**，手改会漂移。
- 发布提交里必须还是发布版号（标签指向的代码就是那一版）；开发版号的迭代由脚本在紧随其后的独立提交里做，并在同一个提交里保持 `version.json` 不变。
- 版本号基线是 `version.json` 而不是 `package.json`：开发版号本来就高于线上，只有低于 `version.json` 才需要 `--allow-downgrade`。
- `version.json` 必须在 `master` 上，它是已装客户端检测更新的唯一数据源。
- 令牌来源只有两处：环境变量 `GITEE_TOKEN`，或仓库外的一行文件 `~/.gitee-token`（`scripts/gitee-release.ts` 自动读取，并打印来源）。**不要**把令牌写进仓库内任何文件、不要贴进对话或提交信息；不要打印令牌值本身。
- `git push` 用的是系统 Git 凭据管理器，与上面的 Gitee API 令牌无关，撤销令牌不影响推送。
- 不改 `src-tauri/Cargo.toml` 里 `custom-protocol` feature 与 `indexmap` 兼容声明（见 README「已知上游问题」，删了会打出空白窗口或编译失败）。
- 提交前跑 `vp check --fix` 与 `vp test`；推送被钩子拦下就修，不用 `--no-verify`，不强推 `master`。

- 令牌来源只有两处：环境变量 `GITEE_TOKEN`，或仓库外的一行文件 `~/.gitee-token`（`scripts/gitee-release.ts` 自动读取，并打印来源）。**不要**把令牌写进仓库内任何文件、不要贴进对话或提交信息；不要打印令牌值本身。
- `git push` 用的是系统 Git 凭据管理器，与上面的 Gitee API 令牌无关，撤销令牌不影响推送。
- 不改 `src-tauri/Cargo.toml` 里 `custom-protocol` feature 与 `indexmap` 兼容声明（见 README「已知上游问题」，删了会打出空白窗口或编译失败）。
- 提交前跑 `vp check --fix` 与 `vp test`；推送被钩子拦下就修，不用 `--no-verify`，不强推 `master`。

## 代码约定

- 版本号、应用名的唯一出处是 `package.json`（经 `src/lib/appMeta.ts` 暴露），界面里不要硬编码版本号。
- 工具类/模块保持纯净，不在里面塞实体类型定义；长注释写「为什么」，不要复述代码。
- 打包产物、`dist/`、`src-tauri/target/`、`.scripts/` 都不入库（见 `.gitignore`），不要 `git add -f`。
