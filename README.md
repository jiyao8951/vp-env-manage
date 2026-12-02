# EnvManager

**Vite+ 环境管理的桌面 GUI。** 把 `vp env` 的安装、切换、固定与审计变成可点、可预览、可回退的操作。

![系统页](docs/system-zh.png)

Windows 桌面应用，Tauri 2 + React 19，单个免安装 exe（约 5.8 MB），只依赖系统自带的 WebView2。运行时要求本机已安装 **Vite+ ≥ 1.7.0**（[viteplus.dev](https://viteplus.dev)），所有版本操作都通过它的 `vp env` 命令完成。

| 属性     | 说明                                                                                  |
| -------- | ------------------------------------------------------------------------------------- |
| **形态** | 固定 1520×940 窗口，自绘标题栏，可置顶；单实例，关闭即退出                            |
| **数据** | 全部留在本机（`%APPDATA%\dev.envmanager.app\config.json` + localStorage），不联网上报 |
| **许可** | MIT                                                                                   |

## 功能

三个页面按**作用范围**划分，互相不越界：

| 页面     | 范围     | 能做什么                                                                         |
| -------- | -------- | -------------------------------------------------------------------------------- |
| **系统** | 整台机器 | 环境自检、版本安装 / 卸载 / 设为默认、托管与 shim、PATH 审计、Vite+ 自升级       |
| **项目** | 所选目录 | 解析项目环境、pin / unpin（写前预览 + 自动备份）、Vite+ 依赖同步、安装环境与依赖 |
| **设置** | 应用自身 | 主题、窗口置顶、vp 探测、多镜像版本数据源、数据目录、关于                        |

四条贯穿全应用的设计约束：

- **不做静默改写** —— 启动自检只读；安装、升级、切换托管必须由用户点击触发
- **写前可预览、写后有备份** —— pin / unpin 先给文件级 diff，执行前把将被改的文件备份到 `pin-backups/<时间戳>/`
- **按检测结果决定可用性** —— Vite+ 未就绪时写操作直接停用并给引导，不让人「点了才报错」
- **检测不到就少显示** —— 版本范围无法安全判定时隐藏按钮，宁可不做也不误写

### 系统 · 全局环境

- **启动自检**：未装 `vp` 只给安装引导（`irm https://vite.plus/ps1 | iex`）；低于 1.7.0 只提示，需点按钮才执行 `vp upgrade`。解析到项目内 `node_modules` 副本时会拒绝升级（本地副本无法自我升级）
- **已安装版本**：Node / pnpm / npm / Yarn / Bun 分组列出，每行就地「设为系统默认」「卸载」；只标记确定性的**系统默认**，不展示依赖进程目录的 `current`
- **可安装版本**：`vp env list-remote` 按大版本分组，每组最新 3 个，标注 LTS 代号 / 最新 / 已安装；Node 只保留 LTS 线（≥ 18）与当前最新大版本；`--lts` 仅对 Node 有效。远端失败时回退上次缓存并标注数据时间
- **托管与维护**：`vp env on|off` 切换托管 / 系统优先、`--refresh` 重建 shims、`vp env clean` 清理残留
- **PATH 审计**：Rust 侧自行核对 `node` / 各包管理器在 PATH 与 shim 目录的命中顺序（不依赖 `vp doctor`），发现问题给告警条与修复入口
- **Vite+ 自升级**：有新版时出现「可更新 · vX」，弹窗内流式回显 `vp upgrade`，可随时取消
- 底部常驻**命令输出**面板，完整回显每条操作输出，可复制 / 清除

### 项目 · 单目录环境

- 顶部常驻项目路径，所有查询与写入都限定在该目录；未选目录时只显示选择引导
- 四张状态卡：当前 Node、生效 pin 数、包管理器、托管模式与项目根
- **只读解析**：`.nvmrc` / `.node-version` / `.nvmcp` / `engines` / `volta` / `packageManager` / `devEngines`，展示命中值、生效层级、被覆盖项与冲突（范围与具体版本能互相覆盖时不算冲突）
- **pin / unpin**：写入目标可选 自动 / `.node-version` / `.nvmrc` / `devEngines` / `packageManager`；自动模式下 Node 写入当前目录，包管理器在已有顶层 `packageManager` 时更新它、否则写入 `devEngines`。执行前展示**文件级变更预览**（新建 / 修改 / 移除 + 路径），改到项目之外的上层目录会标注影响范围；固定后同工具的 `engines` / `volta` / `devEngines` 字段一并对齐，包管理器两处声明重复时只保留一处（优先顶层 `packageManager`）
- **Vite+ 依赖同步**：面板按需出现，已对齐即隐藏；目标版本永远是**本机 CLI 版本**，不追 registry 的「最新」，避免把项目写到 CLI 尚不支持的版本

  | 项目声明          | 面板行为                                                                                                   |
  | ----------------- | ---------------------------------------------------------------------------------------------------------- |
  | 未接入            | 「接入 vite-plus」→ 官方 `vp migrate --no-interactive`，输出流式展示                                       |
  | 低于 CLI          | 「更新到 vX」→ 只改 `package.json` 的 `vite-plus` / `vite` / `overrides.vite`，core 取自 registry manifest |
  | 高于 CLI          | 只提示先把 CLI 升级，**不降级**                                                                            |
  | 已对齐 / 无法判定 | 隐藏（`1.8.x`、prerelease、复合范围一律不提供按钮）                                                        |

- **安装**：`vp env install`（按项目 pin 装齐运行时）与 `vp install`（按 `package.json` 装依赖）是两个入口，互不顶替
- Vite+ 未就绪时整页写操作停用，根因只由顶部引导条说明，不再重复显示底层报错

### 设置

- 主题（跟随系统 / 浅色 / 深色，只影响界面）、窗口置顶、退出应用
- **vp 探测**：自动定位并校验身份，展示目录、可执行文件、版本与 PATH 中的副本数量；多个副本时列出各自版本并提示不同终端可能解析到不同版本
- **版本数据源**：可安装版本与 vite-plus 版本查询并行跑多个源，谁先返回完整数据先显示；镜像比官方旧时自动换回官方数据。官方源始终参与，npmmirror / 清华 TUNA 默认开启，北外 / 腾讯云 / 华为云默认关闭作为备用
- 数据目录一键打开；关于页信息取自 `package.json`，不硬编码

### 运行时保障

- **取消**：`vp` 子进程在后端注册，取消即终止**整个进程树**并回读确认是否有残留
- **分级超时**（超时同样终止进程树）：读取 30 s · 远端 60 s · 写操作 300 s · `vp install` 600 s · 自举安装 900 s · `vp upgrade` 1800 s
- **失败分类**：网络 / 权限 / 磁盘 / 文件占用 / 系统工具链模式（`VP_ENV_FORBIDDEN=1`），各给下一步建议；安装失败可「重试」或「清理残留并重试」
- **操作互斥**：install / uninstall / pin / default / clean / setup 共用一把锁，并发写同一安装目录直接拒绝
- **缓存**：进页面先用快照渲染，后台静默核对，内容一致不重渲染；远端列表 5 min、项目环境 30 s（重新获焦再核一次）；任何写操作成功后递增 `envRevision`，其它页面切回立即重新核对

## 界面

界面支持中 / 英文切换（标题栏右上角的 `EN` / `中` 按钮），语言选择保存在本机。下面按中英文各给一组，四个页面在两种语言下布局一致。

**中文**

顶部即系统页：左栏状态与审计，右栏版本管理，底部命令输出。

![系统页](docs/system-zh.png)

**系统 · 可安装版本** —— 按大版本分组，每组最新 3 个：

![系统 · 可安装版本](docs/system-versions-zh.png)

**项目** —— 顶部路径限定作用范围，左栏系统已装版本，右栏项目环境与固定：

![项目页](docs/project-zh.png)

**设置** —— 外观、窗口、vp 探测、版本数据源、数据与关于：

![设置页](docs/settings-zh.png)

**English**

![System](docs/system-en.png)

**System · Available versions**

![System · Available versions](docs/system-versions-en.png)

**Projects**

![Projects](docs/project-en.png)

**Settings**

![Settings](docs/settings-en.png)

## 技术栈

| 层   | 组件                                      | 版本                                                       |
| ---- | ----------------------------------------- | ---------------------------------------------------------- |
| 桌面 | Tauri / `tauri-build`                     | 2.12.5 / 2.7.4                                             |
| 桌面 | `tauri-plugin-dialog` / `single-instance` | 2.8.4（JS 2.8.3）/ 2.5.5                                   |
| 前端 | React / React DOM                         | 19.3.1                                                     |
| 前端 | Vite+（构建）                             | 1.8.0，`vite` 指向 `@voidzero-dev/vite-plus-core@8.3.8001` |
| 前端 | TypeScript                                | 7.1.0-beta（Go 原生编译器 tsgo）                           |
| 前端 | `@vitejs/plugin-react`                    | 6.3.0                                                      |
| 后端 | Rust                                      | edition 2021，`rust-version = 1.100.0`                     |
| 后端 | serde / serde_json / semver               | 1 / 1.0.154 / 1.0.28                                       |
| 后端 | ureq（registry 直连，rustls）             | 3                                                          |
| 构建 | bun / Rust 工具链                         | 1.4.5 · stable 1.100.0（`x86_64-pc-windows-msvc`）         |

> 前端构建由 Vite+ 统一驱动（`vp dev` / `vp build`）；TypeScript 7 的 npm 包名仍是 `typescript`，`bun run tsgo` 调用其内置二进制。

## 架构

```
React 组件 (src/components/*)
  → src/lib/api.ts              invoke<T>() 类型化封装
  → #[tauri::command]          src-tauri/src/lib.rs 注册
  → src-tauri/src/*.rs         命令实现、进程管理、文件读写
  → vp CLI 子进程 / 本机配置文件
```

- 前端只经 `api.ts` 调后端，组件里不直接写 `invoke("...")`
- 新增一条 `vp` 命令要动三处：`api.ts` 封装、`lib.rs` 实现、`generate_handler![…]` 注册
- Rust 侧按职责分文件：`vp.rs`（定位、超时、进程树、诊断）、`pin.rs`（pin 解析与 diff）、`vpsync.rs`（registry / package.json 改写）、`config.rs`（原子写 + 备份）

### 版本检测：三层

界面上所有「要不要显示 / 能不能点」的判断都收敛到这三层，避免各处各自推断：

| 层      | 检查                                               | 实现                                                 | 缓存                     | 决定的行为                               |
| ------- | -------------------------------------------------- | ---------------------------------------------------- | ------------------------ | ---------------------------------------- |
| L1 能力 | vp 是否存在、身份是否正确、≥ 1.7.0、是否项目内副本 | `vp --version`                                       | 不缓存                   | 未通过：系统页只留引导，项目页写操作停用 |
| L2 更新 | CLI 是否最新                                       | `vp upgrade --check` 优先，registry `dist-tags` 兜底 | 官方 24 h / registry 1 h | 「可更新」按钮；项目页同步目标版本       |
| L3 项目 | 项目 `vite-plus` 与 CLI 的关系                     | 声明解析 + registry core 映射                        | 版本列表 5 min           | 依赖同步面板四态                         |

- **官方优先、结构化兜底**：「是否最新」以 `vp upgrade --check` 为准（能识别 Homebrew、`--tag` 渠道、自定义 registry），解析不出结论时才用 registry，并在结果里标明来源
- **一律语义化比较**：只有 `latest > current` 才提示可更新；缓存按「vp 路径 + 本地版本」隔离，命令行自行升级后旧结论立即失效
- **结构不匹配要报错**：`vp env list --json` 缺顶层 `node` / `package_managers` 时显式报错，而不是渲染成「暂无安装」

## 快速开始

前置：bun、Rust stable（MSVC 工具链 + Windows SDK）、WebView2（Win10 1803+ / Win11 内置）；环境管理功能还要求本机 **Vite+ ≥ 1.7.0**。

```bash
bun install            # 安装依赖
bun run tauri:dev      # 完整开发模式（前端热重载 + Rust 重编译）
bun run package        # 打包 → dist-release/EnvManager.exe
```

| 命令                | 作用                                           |
| ------------------- | ---------------------------------------------- |
| `bun run dev`       | 仅前端（浏览器里没有 Tauri IPC，数据是空状态） |
| `bun run typecheck` | tsgo 类型检查                                  |
| `vp check`          | oxfmt + oxlint + 类型，提交前跑                |
| `vp test`           | 前端单测（vitest）                             |
| `cargo test --lib`  | Rust 单测（联网用例按 `#[ignore]` 跳过）       |

开发细节：`tauri:dev` 会先检测本项目是否已有实例（有则聚焦旧窗口并退出）、从 1520 起自动探测端口并同步给 `devUrl`；窗口置顶 / 拖动 / 最小化这类原生行为只能手测。

## 打包

只产出**免安装绿色版**，不生成安装程序：

```bash
bun run package        # = bun scripts/package.ts
```

脚本依次：结束残留进程 → `tauri build --no-bundle` → 清理 `dist-release/` → 复制为 `dist-release/EnvManager.exe`。不依赖 NSIS、不联网。

> 直接 `cargo build --release` 只会把裸 exe 放在 `src-tauri/target/release/envmanager.exe`；要可分发产物请用上面的命令。

## 版本与发版

版本号有两层，都由 `scripts/release.ts` 统一维护，**不要手改**：

| 层级     | 字段                | 位置                                              | 作用                                   |
| -------- | ------------------- | ------------------------------------------------- | -------------------------------------- |
| 对外版本 | `version`（x.y.z）  | `package.json` / `tauri.conf.json` / `Cargo.toml` | 展示、文件版本资源、Gitee 标签         |
| 内部版本 | `build`（自增整数） | `package.json` / `version.json`                   | 同一 semver 下的重新构建也能识别出更新 |

启动 1.5 秒后应用会静默请求 `https://gitee.com/jiyao9385/env-manager/raw/master/version.json`：远端 semver 更高、或 semver 相同但 `build` 更大时，标题栏右侧出现「vX.Y.Z 可升级」提示，点击打开发行版页。检查失败不打扰用户，设置 → 关于里可以手动检查。

版本号分两条线：**代码里的版号**（`package.json` / `tauri.conf.json` / `Cargo.toml`）永远指向下一个要发的版本，**`version.json`** 只记录已经发出去的那一版。发版脚本会在发布提交之后自动把代码版号迭代到下一版，所以平时的提交天然属于下一版，不需要手动动版本号。

面向用户的改动记录在 [CHANGELOG.md](CHANGELOG.md)：未发版的改动写进「未发布」段，发版时由脚本归档成版本段，Gitee 发行版说明也从这里取。

```bash
# 发布当前开发版号（打包 + 归档日志 + 提交打标签推送 + 迭代到下一版）
bun scripts/release.ts --bump --commit

# 换一个版本号发、只打包不提交
bun scripts/release.ts 0.2.0
```

改完版本并打包后，用令牌自动创建 Gitee 发行版并上传附件（令牌从 `~/.gitee-token` 或环境变量读）：

```bash
bun scripts/gitee-release.ts
bun scripts/gitee-release.ts --dry-run   # 只看要发什么，不发请求
```

> **完整发版流程见 [docs/release.md](docs/release.md)**：前置检查、版本决策、自检、提交推送、发行版创建、发布后核对、回滚与常见错误，按「命令 + 期望输出 + 停止条件」组织，可以直接交给 AI 工具照做（文末有提示词模板）。

用户侧：标题栏出现「vX.Y.Z 可升级」→ 打开下载页 → 替换旧 `EnvManager.exe`，`config.json` 不受影响。`version.json` 必须推到 `master`，它是用户端检测的唯一数据源；换仓库时 `src-tauri/src/update.rs` 的 `MANIFEST_URL` 与 `scripts/release.ts` 的 `REPO` 要一起改。

## 数据与配置

```json
{
  "vpPath": null,
  "lastProjectDir": null,
  "alwaysOnTop": false,
  "remoteSources": {
    "npmmirror": true,
    "tuna": true,
    "bfsu": false,
    "tencent": false,
    "huawei": false
  },
  "remotePreferred": null
}
```

- 路径 `%APPDATA%\dev.envmanager.app\config.json`；写入是**原子落盘**（临时文件 + 回读校验 → 备份 `.bak` → rename），前端 400 ms 防抖且同一时刻只允许一个写入
- 配置解析失败进恢复向导，不回退空配置、不写盘，避免覆盖用户数据
- `lastProjectDir` 不跨会话保留，每次启动清空
- `vpPath` 为空时按序探测：`VP_PATH` → 全局 PATH → 已知安装位置 → 项目内 `node_modules/.bin`，每个候选都要通过 `vp --version` 身份校验
- 纯 UI 状态在 localStorage：`envmanager.theme` / `remote.*` / `installed.*` / `project.*` / `envRevision`

## 命令对照

| 目的              | 命令                                                | 界面位置              |
| ----------------- | --------------------------------------------------- | --------------------- |
| 查看可安装版本    | `vp env list-remote [--lts] [--all]`                | 系统 · 可安装版本     |
| 安装 / 卸载版本   | `vp env install <spec>` / `vp env uninstall <spec>` | 系统 · 版本列表       |
| 全局默认          | `vp env default <spec>` / `--unset`                 | 系统 · 设为系统默认   |
| 托管 ↔ 系统优先   | `vp env on\|off [node\|pm\|…]`                      | 系统 · 托管与维护     |
| 重建 shims / 清理 | `vp env setup --refresh` / `vp env clean`           | 系统 · 托管与维护     |
| 检查 / 升级 Vite+ | `vp upgrade --check` / `vp upgrade`                 | 系统 · 可更新         |
| 按项目固定 / 取消 | `vp env pin <spec> [--target …]` / `vp env unpin`   | 项目 · 固定到项目     |
| 装齐项目运行时    | `vp env install`（项目目录，不带 spec）             | 项目 · 安装项目环境   |
| 安装项目依赖      | `vp install`                                        | 项目 · 安装项目依赖   |
| 接入 vite-plus    | `vp migrate --no-interactive`                       | 项目 · 接入 vite-plus |

> 后端仍封装了 `doctor` / `which` / `print` / `use` / `exec`，界面暂无入口。

## 项目结构

```
docs/                    界面截图 + release.md（发版手册）
src/
  App.tsx                导航、视图切换、配置读写、主题、尺寸提示
  components/            TitleBar / SystemView / ProjectView / SettingsView / StatusCard
                         OperationFeedback / ConsolePanel / ConfigRecovery / Toasts / EmptyState / Icon / Logo
  lib/                   api.ts（命令封装）/ envShared.tsx（快照缓存与操作）
                         version.ts / spec.ts（语义化版本与单测）/ theme.ts
                         appMeta.ts（版本号出处）/ update.ts（更新检测）
  styles.css             全局样式
src-tauri/src/
  lib.rs                 窗口、单实例、命令注册、退出清理
  vp.rs                  vp 定位、命令封装、分级超时、进程树终止、诊断解析
  pin.rs                 项目 pin 只读解析、diff 预览与备份
  vpsync.rs              vite-plus 依赖同步：registry 版本 / core 映射、package.json 改写
  config.rs              config.json 原子读写与恢复
  update.rs              自身更新检测（读 version.json 清单）
version.json             最新版本清单，供已装客户端检查更新
CHANGELOG.md             面向用户的改动记录（未发布段累积，发版归档）
scripts/                 打包（package.ts）/ 发版（release.ts）/ Gitee 发行版（gitee-release.ts）
                         开发启动 / 端口探测 / 图标素材
```

## 已知上游问题

两处已在仓库内修好，改 `src-tauri/Cargo.toml` 前请先读注释：

1. **`indexmap` 缺 `std` feature** —— `tauri-build` 依赖的 `schemars 0.8.22` 引入 `indexmap 1.x` 时未开 `std`，`IndexMap<K, V>` 缺默认泛型参数无法编译。修法：显式声明 `indexmap = { version = "1.9", features = ["std"] }`，并用 `resolver = "1"` 让 build-dependencies 共享 feature。
2. **`custom-protocol` feature 不能删** —— 未启用时 `generate_context!` 走 `devUrl`，`dist/` 不会嵌进 exe，打包后窗口一片空白。

## 许可

MIT © jiyao — 详见 [LICENSE](LICENSE)。
