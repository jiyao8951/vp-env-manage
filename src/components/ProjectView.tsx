import { useCallback, useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import {
  envPathAudit,
  errText,
  pickProjectDir,
  pinBackup,
  pinInspect,
  pinPreview,
  vpCancel,
  vpEnvCurrent,
  vpEnvInstall,
  vpEnvList,
  vpEnvPin,
  vpEnvUnpin,
  vpInstallProject,
  vpSelfCheck,
  VP_STATUS_EVENT,
  vpsyncApply,
  vpsyncMigrate,
  vpsyncState,
  vpsyncVersions,
  type PathAudit,
  type PinChange,
  type PinReport,
  type VpCandidate,
  type VpCurrentResult,
  type VpEnsureResult,
  type VpInstalledItem,
  type VpListResult,
  type VpPlusState,
  type VpPlusVersions,
  type VpSelfCheck,
  type VpStatusPayload,
} from "../lib/api";
import { displayVersion, parseSemver } from "../lib/version";
import {
  PIN_TARGETS,
  REVALIDATE_MS,
  SELECTORS,
  SkeletonRows,
  TONE_ICON,
  TTL_LOCAL,
  TTL_REMOTE,
  envRevision,
  modeInfo,
  pathInside,
  readInstalledCache,
  readProjectCache,
  sameSnapshot,
  useVpOps,
  writeProjectCache,
  type Notify,
} from "../lib/envShared";
import Icon from "./Icon";
import { OperationFeedback, OperationProgress } from "./OperationFeedback";
import StatusCard from "./StatusCard";
import { useI18n, type Translate } from "../lib/i18n";

interface Props {
  vpPath: string | null;
  /** 当前所选项目：本页所有查询与写入都限定在这个目录 */
  projectDir: string | null;
  onProjectDirChange: (dir: string) => void;
  notify: Notify;
  /** App 启动自检结果（与系统页同一来源）：Vite+ 未就绪时停用本页写入操作 */
  ensure: VpEnsureResult | null;
  ensureBusy: boolean;
}

interface PinDialogSelection {
  nodeVersion: string;
  pmName: string;
  pmVersion: string;
}

function preferredInstalledVersion(
  items: VpInstalledItem[] | undefined,
  preferred?: string | null,
): string {
  const wanted = preferred ? displayVersion(preferred) : null;
  const selected =
    (wanted ? items?.find((item) => displayVersion(item.version) === wanted) : undefined) ??
    items?.find((item) => item.default) ??
    items?.[0];
  return selected ? displayVersion(selected.version) : "";
}

async function confirm(message: string, title: string): Promise<boolean> {
  try {
    return await ask(message, { title, kind: "warning" });
  } catch {
    return typeof window !== "undefined" && window.confirm(message);
  }
}

/** core 版本 → npm 别名写法（package.json 中 vite / overrides.vite 的值） */
const vpPlusAliasOf = (core: string) => `npm:@voidzero-dev/vite-plus-core@${core}`;

/** 把预览结果压成确认框里的一句话，避免再单独做一步「变更预览 + 确认写入」 */
function describeChanges(changes: PinChange[], t: Translate): string {
  if (!changes.length) return t("未检测到需要变更的文件");
  const label: Record<string, string> = {
    create: "新建",
    update: "修改",
    remove: "移除",
    unchanged: "无变化",
  };
  return changes.map((c) => `${t(label[c.action] ?? c.action)} ${c.path}`).join("\n");
}

/** vite-plus 远端版本列表的本地缓存（结构与 readRemoteCache 相同，但数据形状不同） */
const VPPLUS_CACHE_KEY = "envmanager.remote.vpplus";

function readVpPlusCache(): { at: number; data: VpPlusVersions } | null {
  try {
    const raw = localStorage.getItem(VPPLUS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: number; data?: VpPlusVersions };
    if (typeof parsed.at !== "number" || !parsed.data) return null;
    return { at: parsed.at, data: parsed.data };
  } catch {
    return null;
  }
}

function writeVpPlusCache(data: VpPlusVersions) {
  try {
    localStorage.setItem(VPPLUS_CACHE_KEY, JSON.stringify({ at: Date.now(), data }));
  } catch {
    /* 存储配额不足时静默忽略 */
  }
}

/**
 * 项目页：版本清单只来自系统已安装列表（vp env list）。
 * 流程是「先在系统页装好版本 → 再到这里固定到项目」，所以不提供可安装版本列表。
 * 写操作全部走 quiet 模式：成功只弹一个短 toast，不产生页面内反馈条或控制台。
 */
export default function ProjectView({
  vpPath,
  projectDir,
  onProjectDirChange,
  notify,
  ensure,
  ensureBusy,
}: Props) {
  const { t } = useI18n();
  const hasDir = !!projectDir && !!projectDir.trim();
  /** L1 检查（vp 存在、身份正确且 ≥ 最低版本）：未通过时本页写入操作全部停用 */
  const vpReady = !!ensure?.ok && !!ensure?.compliant;
  const cacheKey = `${vpPath ?? ""}|${projectDir ?? ""}`;
  // 先用该项目上次成功的快照渲染（避免每次进页面都等三条命令），再在后台核对
  const [cached] = useState(() => (hasDir ? readProjectCache(cacheKey) : null));
  const [current, setCurrent] = useState<VpCurrentResult | null>(cached?.current ?? null);
  const [pinReport, setPinReport] = useState<PinReport | null>(cached?.pinReport ?? null);
  // 版本清单是系统级数据，项目页没有快照时先借系统页的缓存，避免左侧整块骨架屏
  const [installed, setInstalled] = useState<VpListResult | null>(
    cached?.installed ?? readInstalledCache(vpPath ?? "")?.installed ?? null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [projectCopies, setProjectCopies] = useState<VpCandidate[]>([]);
  const [pinTarget, setPinTarget] = useState("");
  const [pinDialog, setPinDialog] = useState<PinDialogSelection | null>(null);
  const [unpinScope, setUnpinScope] = useState("");
  const [unpinTarget, setUnpinTarget] = useState("");

  // 快照存在时视作已加载：短时间内切页不会重复拉取，后台核对只更新有变化的字段
  const loadedKeyRef = useRef(cached ? cacheKey : "");
  const loadedAtRef = useRef(cached?.at ?? 0);
  // 快照写入时的环境变更版本号；变过（例如刚在系统页装了新版本）就立即重新核对
  const loadedRevRef = useRef(cached?.rev ?? 0);
  const dataKeyRef = useRef(cacheKey);
  const refreshSeqRef = useRef(0);

  /** 项目刷新：带 cwd 的 current + pin 解析 + 系统已安装清单；失败沿用旧值 */
  const refresh = useCallback(
    async (force = false) => {
      const key = `${vpPath ?? ""}|${projectDir ?? ""}`;
      if (
        !force &&
        loadedKeyRef.current === key &&
        loadedRevRef.current === envRevision() &&
        Date.now() - loadedAtRef.current < REVALIDATE_MS
      ) {
        return;
      }
      const seq = ++refreshSeqRef.current;
      if (!projectDir || !projectDir.trim()) {
        if (seq === refreshSeqRef.current) {
          setCurrent(null);
          setPinReport(null);
          setInstalled(null);
          setLoadError(null);
          loadedKeyRef.current = key;
          loadedAtRef.current = Date.now();
        }
        return;
      }
      const [c, p, l] = await Promise.allSettled([
        vpEnvCurrent(vpPath, projectDir),
        pinInspect(projectDir),
        vpEnvList(vpPath),
      ]);
      if (seq !== refreshSeqRef.current) return;
      // 与快照一致时保留原引用，跳过整页重渲染；有变化才替换
      if (c.status === "fulfilled") {
        const next = c.value;
        setCurrent((prev) => (sameSnapshot(prev, next) ? prev : next));
      }
      if (p.status === "fulfilled") {
        const next = p.value;
        setPinReport((prev) => (sameSnapshot(prev, next) ? prev : next));
      }
      if (l.status === "fulfilled") {
        const next = l.value;
        setInstalled((prev) => (sameSnapshot(prev, next) ? prev : next));
      }
      // 失败项沿用上一次快照，避免把已经取到的内容覆盖成空
      const prevSnap = readProjectCache(key);
      writeProjectCache(key, {
        current: c.status === "fulfilled" ? c.value : (prevSnap?.current ?? null),
        pinReport: p.status === "fulfilled" ? p.value : (prevSnap?.pinReport ?? null),
        installed: l.status === "fulfilled" ? l.value : (prevSnap?.installed ?? null),
      });
      const failed = [c, p, l].find((r) => r.status === "rejected");
      setLoadError(failed && failed.status === "rejected" ? errText(failed.reason) : null);
      loadedKeyRef.current = key;
      loadedAtRef.current = Date.now();
      loadedRevRef.current = envRevision();
    },
    [vpPath, projectDir],
  );

  const ops = useVpOps(notify, () => refresh(true));

  // 切换项目时先切到该项目自己的快照，避免沿用上一个项目的数据
  useEffect(() => {
    if (dataKeyRef.current === cacheKey) return;
    dataKeyRef.current = cacheKey;
    const snap = hasDir ? readProjectCache(cacheKey) : null;
    setCurrent(snap?.current ?? null);
    setPinReport(snap?.pinReport ?? null);
    setInstalled(snap?.installed ?? readInstalledCache(vpPath ?? "")?.installed ?? null);
    setLoadError(null);
    loadedKeyRef.current = snap ? cacheKey : "";
    loadedAtRef.current = snap?.at ?? 0;
    loadedRevRef.current = snap?.rev ?? 0;
  }, [cacheKey, hasDir]);

  useEffect(() => {
    void refresh(false);
  }, [refresh]);

  // 窗口重新获得焦点通常意味着用户刚在终端 / 编辑器里动过环境或 pin，
  // 这里只压掉 2 秒内的重复触发，不受 30 秒快照窗口限制
  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - loadedAtRef.current < TTL_LOCAL) return;
      void refresh(true);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  /** 项目内 vp CLI 副本：优先复用系统页缓存的 PATH 审计，避免每次进页面都重跑 vp --version。
   *  未选择项目目录时不检测，等选好后再执行 */
  useEffect(() => {
    if (!hasDir) {
      setProjectCopies([]);
      return;
    }
    let alive = true;
    const applyAudit = (audit: PathAudit | null) => {
      if (!alive) return;
      setProjectCopies(
        (audit?.vp_candidates ?? []).filter(
          (c) =>
            c.scope === "project" &&
            (!c.project || !projectDir || pathInside(projectDir, c.project)),
        ),
      );
    };
    const cachedAudit = readInstalledCache(vpPath ?? "")?.pathAudit ?? null;
    applyAudit(cachedAudit);
    if (!cachedAudit)
      void envPathAudit(vpPath)
        .then(applyAudit)
        .catch(() => applyAudit(null));
    return () => {
      alive = false;
    };
  }, [hasDir, vpPath, projectDir]);

  const needDir = (): boolean => {
    if (hasDir) return true;
    notify("error", t("请先选择项目目录"));
    return false;
  };

  const pickDir = async () => {
    try {
      const dir = await pickProjectDir(projectDir);
      if (dir) onProjectDirChange(dir);
    } catch (e) {
      notify("error", t("选择目录失败"), errText(e));
    }
  };

  /* ------------------------------------------------------------ 版本操作 */

  const openPinDialog = (selector: string, clickedVersion: string) => {
    const pmIds = SELECTORS.filter((s) => !s.isNode).map((s) => s.id);
    const currentPmName = current?.package_manager?.name?.toLowerCase() ?? "";
    const currentPmItems = installed?.package_managers?.[currentPmName];
    const fallbackPmName =
      pmIds.find((id) => installed?.package_managers?.[id]?.some((item) => item.default)) ??
      pmIds.find((id) => (installed?.package_managers?.[id]?.length ?? 0) > 0) ??
      "npm";
    const pmName =
      selector === "node" ? (currentPmItems?.length ? currentPmName : fallbackPmName) : selector;
    const preferredPmVersion = pmName === currentPmName ? current?.package_manager?.version : null;
    setPinDialog({
      nodeVersion:
        selector === "node"
          ? clickedVersion
          : preferredInstalledVersion(installed?.node, current?.node?.version),
      pmName,
      pmVersion:
        selector === "node"
          ? preferredInstalledVersion(installed?.package_managers?.[pmName], preferredPmVersion)
          : clickedVersion,
    });
  };

  const doPinVersion = async (selection: PinDialogSelection) => {
    if (!needDir()) return;
    const specs = [`node@${selection.nodeVersion}`, `${selection.pmName}@${selection.pmVersion}`];
    const summary = `Node.js ${selection.nodeVersion} + ${selection.pmName} ${selection.pmVersion}`;
    try {
      const changes = await pinPreview(projectDir!, specs, pinTarget || null, false);
      const outside = changes.some((c) => !pathInside(projectDir!, c.path));
      const ok = await confirm(
        t(
          "将把 {summary} 固定到当前项目：\n{projectDir}\n\n{changes}{outside}\n\n执行前会自动备份将被修改的文件。",
          {
            summary,
            projectDir: projectDir!,
            changes: describeChanges(changes, t),
            outside: outside
              ? `\n\n${t("注意：有文件位于项目目录之外（上层 workspace 根），会影响该目录下的其它项目。")}`
              : "",
          },
        ),
        t("固定到当前项目"),
      );
      if (!ok) return;
      setPinDialog(null);
      const changed = changes.filter((c) => c.action !== "unchanged");
      if (changed.length) await pinBackup(changed.map((c) => c.path));
      const done = await ops.runOp(
        t("固定 {summary} 到项目", { summary }),
        () => vpEnvPin(projectDir!, specs, vpPath, pinTarget || null, false, false),
        undefined,
        true,
      );
      if (done) void refresh(true);
    } catch (e) {
      notify("error", t("固定到项目失败"), errText(e));
    }
  };

  const doUnpin = async () => {
    if (!needDir()) return;
    const previewSpecs =
      unpinScope === ""
        ? ["node@0", "pnpm@0", "npm@0", "yarn@0", "bun@0"]
        : unpinScope === "pm"
          ? ["pnpm@0", "npm@0", "yarn@0", "bun@0"]
          : [`${unpinScope}@0`];
    const ok = await confirm(
      t("将取消当前项目的固定（{scope}）：\n{projectDir}\n\n执行前会自动备份被修改的文件。", {
        scope: unpinScope || t("全部"),
        projectDir: projectDir!,
      }),
      t("取消项目固定"),
    );
    if (!ok) return;
    try {
      const changes = await pinPreview(projectDir!, previewSpecs, unpinTarget || null, true);
      const changed = changes.filter((c) => c.action !== "unchanged");
      if (changed.length) await pinBackup(changed.map((c) => c.path));
    } catch {
      /* 预览失败不阻断 unpin，实际写入以 vp 输出为准 */
    }
    await ops.runOp(
      t("取消项目固定"),
      () => vpEnvUnpin(projectDir!, unpinScope || null, vpPath, unpinTarget || null),
      undefined,
      true,
    );
  };

  const doInstallProjectEnv = async () => {
    if (!needDir()) return;
    const ok = await confirm(
      t("将按此项目的固定配置安装完整的 Node.js 与包管理器环境：\n{projectDir}", {
        projectDir: projectDir!,
      }),
      t("安装项目环境"),
    );
    if (ok) {
      await ops.runOp(
        t("安装项目环境"),
        () => vpEnvInstall(null, vpPath, projectDir),
        undefined,
        true,
      );
    }
  };

  const doInstallProjectDeps = async () => {
    if (!needDir()) return;
    const ok = await confirm(
      t(
        "将在此项目目录执行 vp install（安装 package.json 依赖）：\n{projectDir}\n\n这不会安装 Node.js / 包管理器；需要它们时请用「安装项目环境」。",
        { projectDir: projectDir! },
      ),
      t("安装项目依赖"),
    );
    if (ok) {
      await ops.runOp(
        t("安装项目依赖"),
        () => vpInstallProject(projectDir!, vpPath),
        undefined,
        true,
      );
    }
  };

  /* ------------------------------------------------------ Vite+ 依赖同步 */

  const [vpPlusState, setVpPlusState] = useState<VpPlusState | null>(null);
  const [vpPlusStateError, setVpPlusStateError] = useState<string | null>(null);
  const [vpPlusVersions, setVpPlusVersions] = useState<VpPlusVersions | null>(
    () => readVpPlusCache()?.data ?? null,
  );
  const [vpPlusVersionsError, setVpPlusVersionsError] = useState<string | null>(null);
  const [selfCheck, setSelfCheck] = useState<VpSelfCheck | null>(null);
  const vpPlusSeqRef = useRef(0);

  /** 读取项目 package.json 中 vite-plus 相关依赖现状 */
  const refreshVpPlusState = useCallback(async () => {
    if (!projectDir || !projectDir.trim()) {
      setVpPlusState(null);
      setVpPlusStateError(null);
      return;
    }
    const seq = ++vpPlusSeqRef.current;
    try {
      const state = await vpsyncState(projectDir);
      if (seq !== vpPlusSeqRef.current) return;
      setVpPlusState(state);
      setVpPlusStateError(null);
    } catch (e) {
      if (seq !== vpPlusSeqRef.current) return;
      setVpPlusState(null);
      setVpPlusStateError(errText(e));
    }
  }, [projectDir]);

  useEffect(() => {
    void refreshVpPlusState();
  }, [refreshVpPlusState]);

  /** 远端版本列表：TTL 内用缓存，过期或失败保留旧数据并提示；手动刷新可跳过 TTL。
   *  未选择项目目录时先不请求，等选好后再拉取 */
  const [vpPlusForce, setVpPlusForce] = useState(0);
  useEffect(() => {
    if (!hasDir) return;
    const cached = readVpPlusCache();
    if (!vpPlusForce && cached && Date.now() - cached.at < TTL_REMOTE) {
      setVpPlusVersions(cached.data);
      setVpPlusVersionsError(null);
      return;
    }
    let alive = true;
    const seq = ++vpPlusSeqRef.current;
    vpsyncVersions()
      .then((data) => {
        if (!alive || seq !== vpPlusSeqRef.current) return;
        setVpPlusVersions(data);
        setVpPlusVersionsError(null);
        writeVpPlusCache(data);
      })
      .catch((e) => {
        if (!alive || seq !== vpPlusSeqRef.current) return;
        setVpPlusVersionsError(errText(e));
      });
    return () => {
      alive = false;
    };
  }, [hasDir, vpPlusForce]);

  /** 系统 vp 统一检测结果：「是否最新」与系统页共用 vp_self_check 单源判定（后端 24h 缓存）。
   *  未选择项目目录时先不检测，等选好后再执行 */
  useEffect(() => {
    if (!hasDir) return;
    let alive = true;
    vpSelfCheck(vpPath)
      .then((r) => {
        if (alive) setSelfCheck(r);
      })
      .catch(() => {
        if (alive) setSelfCheck(null);
      });
    return () => {
      alive = false;
    };
  }, [hasDir, vpPath]);

  /** 有 core 映射的正式版本（降序）；registry 列表只用于取目标版本的配套 core 映射 */
  const vpPlusStable = (vpPlusVersions?.versions ?? []).filter((v) => !v.prerelease && v.core);
  /** 系统 vp CLI 是否已是最新版：统一读 vp_self_check 的官方 up_to_date 判定（单源），
   *  不再用 registry 列表与本地版本做字符串比较，避免两通道结论分歧 */
  const vpPlusSystemLatest = !!selfCheck?.up_to_date;
  /** 未接入 vite-plus：既没有 vite-plus 依赖，vite / overrides.vite 也没用 core 别名 */
  const vpPlusNoDeps = !!vpPlusState && !vpPlusState.has_vite_plus && !vpPlusState.core_version;
  /** 系统 vp 已确认最新时，其版本号即同步目标：项目依赖对齐本机 CLI（官方 migrate 语义），
   *  不取 registry 最新，避免把项目同步到比 CLI 更新的版本 */
  const vpSyncTarget = vpPlusSystemLatest ? (selfCheck?.current ?? null) : null;
  /** 目标版本在 registry 里的配套 core 版本（仅用于展示与写入别名） */
  const vpSyncTargetCore =
    (vpSyncTarget ? vpPlusStable.find((v) => v.version === vpSyncTarget)?.core : null) ?? null;
  const projectVpPlusVersion = vpPlusState?.vite_plus_value ?? null;

  /** 语义化比较：a < b → -1，相等 → 0，a > b → 1（缺段按 0 补齐） */
  const cmpSemver = (a: string, b: string): number => {
    const A = parseSemver(a);
    const B = parseSemver(b);
    for (let i = 0; i < 3; i++) {
      if (A[i] !== B[i]) return A[i] < B[i] ? -1 : 1;
    }
    return 0;
  };

  /** 项目声明值可判定的写法：具体版本（含 ^ ~ v 前缀）或下限范围（>= / >）；其余为 unknown */
  type ParsedSpec =
    | { kind: "exact" | "min" | "min-strict"; version: string }
    | { kind: "any" }
    | { kind: "unknown" };
  const parseProjectSpec = (spec: string): ParsedSpec => {
    const s = spec.trim();
    if (!s || s === "*" || s === "latest" || s.startsWith("workspace:")) {
      return { kind: "any" };
    }
    // 整串锚定：`>=1.8.0` / `> 1.9` 可判定；带第二个约束（如 `>=26.13.0 26.13.0`）判 unknown
    const min = /^(>=|>)\s*v?(\d+(?:\.\d+){0,2})$/.exec(s);
    if (min) return { kind: min[1] === ">=" ? "min" : "min-strict", version: min[2] };
    const exact = /^[\^~=]*\s*v?(\d+(?:\.\d+){0,2})$/.exec(s);
    if (exact) return { kind: "exact", version: exact[1] };
    return { kind: "unknown" };
  };

  /**
   * 项目 vite-plus 声明与同步目标（CLI 版本）的对比结论：
   * - behind：落后于 CLI → 提供「更新到 vX」
   * - ahead：声明高于 CLI → 只提示先升级 CLI，不提供降级
   * - satisfied / unknown：无事可做，按「已完成即隐藏」的设计不显示面板
   */
  const vpPlusVersionState: "no-deps" | "behind" | "ahead" | "satisfied" | "unknown" = (() => {
    if (!vpPlusState) return "unknown";
    if (vpPlusNoDeps) return "no-deps";
    if (!vpSyncTarget || !projectVpPlusVersion) return "unknown";
    const parsed = parseProjectSpec(projectVpPlusVersion);
    switch (parsed.kind) {
      case "any":
        return "satisfied";
      case "min":
        // `>=X`：CLI 满足下限即视为已对齐，否则项目要求比 CLI 更新
        return cmpSemver(parsed.version, vpSyncTarget) <= 0 ? "satisfied" : "ahead";
      case "min-strict":
        // `>X`：CLI 需严格高于下限
        return cmpSemver(parsed.version, vpSyncTarget) < 0 ? "satisfied" : "ahead";
      case "exact": {
        const c = cmpSemver(parsed.version, vpSyncTarget);
        return c < 0 ? "behind" : c === 0 ? "satisfied" : "ahead";
      }
      default:
        return "unknown";
    }
  })();

  /**
   * 面板只在「系统 vp 已是最新 且 项目需要处理」时显示：
   * - 未接入 vite-plus → 提供 vp migrate 迁移
   * - 声明版本落后于 CLI → 提供更新
   * - 声明版本高于 CLI → 只提示先升级 CLI（不提供降级）
   * 系统 vp 非最新、已对齐、未选目录或状态无法判定时一律隐藏。
   */
  const vpPlusVisible =
    hasDir &&
    vpPlusSystemLatest &&
    !!vpPlusState &&
    (vpPlusVersionState === "no-deps" ||
      vpPlusVersionState === "behind" ||
      vpPlusVersionState === "ahead");

  /** 点同步按钮：把项目对齐到本机 CLI 版本；确认框列出逐字段变更，写前由后端自动备份 */
  const doVpSync = async () => {
    if (!needDir() || !vpSyncTarget || !vpSyncTargetCore) return;
    const alias = vpPlusAliasOf(vpSyncTargetCore);
    const lines: string[] = [];
    if (vpPlusState?.vite_plus_value) {
      lines.push(
        `${vpPlusState.vite_plus_slot ?? "devDependencies"}.vite-plus: ${vpPlusState.vite_plus_value} → ${vpSyncTarget}`,
      );
    }
    if (vpPlusState?.vite_value) {
      lines.push(
        `${vpPlusState.vite_slot ?? "devDependencies"}.vite: ${vpPlusState.vite_value} → ${alias}`,
      );
    }
    if (vpPlusState?.overrides_vite) {
      lines.push(`overrides.vite: ${vpPlusState.overrides_vite} → ${alias}`);
    }
    const ok = await confirm(
      t(
        "将把项目的 Vite+ 依赖对齐到本机 CLI 版本 vite-plus {version}（配套 @voidzero-dev/vite-plus-core@{core}）：\n{projectDir}\n\n{changes}\n\n其它依赖保持不动；执行前会自动备份 package.json。完成后请点「安装项目依赖」生效。",
        {
          version: vpSyncTarget,
          core: vpSyncTargetCore,
          projectDir: projectDir!,
          changes: lines.join("\n") || t("（字段无变化）"),
        },
      ),
      t("Vite+ 依赖同步"),
    );
    if (!ok) return;
    const done = await ops.runOp(
      t("同步 vite-plus 到 {version}", { version: vpSyncTarget }),
      () => vpsyncApply(projectDir!, vpSyncTarget),
      (out) => out,
    );
    if (done) void refreshVpPlusState();
  };

  /* -------------------------------------------- vp migrate 弹窗（流式日志） */

  const [migrateOpen, setMigrateOpen] = useState(false);
  const [migrateLines, setMigrateLines] = useState<string[]>([]);
  const [migrateRunning, setMigrateRunning] = useState(false);
  const [migrateCancelled, setMigrateCancelled] = useState(false);
  const [migrateStartedAt, setMigrateStartedAt] = useState<number | null>(null);
  const [migrateStage, setMigrateStage] = useState<VpStatusPayload | null>(null);
  const [migrateFinished, setMigrateFinished] = useState<{
    ok: boolean;
    cancelled: boolean;
    text: string;
  } | null>(null);
  const migrateLogRef = useRef<HTMLPreElement | null>(null);

  // 弹窗打开期间订阅后端逐行输出事件（与系统页升级共用 VP_STATUS_EVENT）
  useEffect(() => {
    if (!migrateOpen) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<VpStatusPayload>(VP_STATUS_EVENT, (e) => {
      if (disposed || !e.payload?.message) return;
      setMigrateStage(e.payload);
      setMigrateLines((prev) => [...prev, e.payload.message]);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [migrateOpen]);

  // 新输出到达时自动滚到底部
  useEffect(() => {
    const el = migrateLogRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [migrateLines]);

  /** 未接入 vite-plus 的项目：确认后在弹窗中执行官方迁移 vp migrate --no-interactive */
  const doVpMigrate = async () => {
    if (!needDir()) return;
    const ok = await confirm(
      t(
        "将在项目目录执行官方迁移命令 vp migrate --no-interactive：\n{projectDir}\n\n迁移会把项目接入 vite-plus（依赖改写、配置与锁文件由 vp 官方完成）；建议项目使用 Vite 7+ / Vitest 4+。完成后请点「安装项目依赖」。\n\n迁移会修改 package.json 等文件，请先保存或提交当前改动。",
        { projectDir: projectDir! },
      ),
      t("接入 vite-plus"),
    );
    if (!ok) return;
    setMigrateOpen(true);
    setMigrateLines([]);
    setMigrateFinished(null);
    setMigrateCancelled(false);
    setMigrateStage(null);
    setMigrateRunning(true);
    setMigrateStartedAt(Date.now());
    try {
      const out = await vpsyncMigrate(projectDir!, vpPath);
      setMigrateFinished({ ok: true, cancelled: false, text: out });
      notify("success", t("已完成 vp migrate"), t("接下来请点「安装项目依赖」"));
      void refreshVpPlusState();
      void refresh(true);
    } catch (e) {
      const text = errText(e);
      const cancelled = text.includes("取消");
      setMigrateFinished({ ok: false, cancelled, text });
      if (!cancelled) notify("error", t("vp migrate 失败"), text);
    } finally {
      setMigrateRunning(false);
      setMigrateStartedAt(null);
    }
  };

  const cancelMigrate = async () => {
    setMigrateCancelled(true);
    try {
      await vpCancel();
    } catch {
      /* 取消失败时等待命令自然结束或超时 */
    }
  };

  /* ------------------------------------------------------------ 派生数据 */

  const mode = modeInfo(current?.node?.mode ?? current?.package_manager?.mode);
  const nodeMissing = current?.node?.installed === false;
  const effectivePins = pinReport?.entries?.filter((e) => e.effective) ?? [];

  /** 当前项目已经解析到这个版本时，不再显示「固定到项目」按钮 */
  const pinnedNode = current?.node?.version ? displayVersion(current.node.version) : null;
  const pmName = current?.package_manager?.name?.toLowerCase() ?? null;
  const pinnedPm = current?.package_manager?.version
    ? displayVersion(current.package_manager.version)
    : null;
  const usedByProject = (selector: string, v: string): boolean =>
    selector === "node" ? pinnedNode === v : selector === pmName && pinnedPm === v;

  /** vp 1.8.0 写到 stderr 的配置警告（如非法 engines.node） */
  const currentWarnings = current?.warnings ?? [];
  /** 系统优先模式下 vp 1.8.0 不再强制切换包管理器，实际版本可能与固定值不同 */
  const exactVersion = /^\d+(?:\.\d+){0,2}$/;
  const pinnedPmEntry = pmName
    ? effectivePins.find((e) => e.key === pmName && exactVersion.test(e.value.trim()))
    : undefined;
  const pmMismatch =
    mode.tone === "warn" &&
    !!pinnedPmEntry &&
    !!pinnedPm &&
    displayVersion(pinnedPmEntry.value) !== pinnedPm;

  const head = (
    <div className="page-head">
      <div className="page-title-row">
        <span className="page-icon">
          <Icon name="pin" size={18} />
        </span>
        <div>
          <h2 className="page-title">{t("项目")}</h2>
          <p className="page-desc">{t("先在「系统」页装好版本，再在这里固定到当前项目")}</p>
        </div>
      </div>
      <div className="page-actions">
        <button
          className="btn ghost sm"
          onClick={() => void refresh(true)}
          disabled={!!ops.busy || !hasDir}
        >
          <Icon name="refresh" size={13} />
          {t("刷新")}
        </button>
      </div>
    </div>
  );

  return (
    <div className="env-view project-fixed">
      {head}

      {/* 项目路径常驻展示：所有信息都明确归属这个目录 */}
      <section className="panel project-bar">
        <span className="project-icon">
          <Icon name="folder" size={16} />
        </span>
        <div className="project-main">
          <span className="project-label">{t("当前项目")}</span>
          {hasDir ? (
            <code className="project-path path-text" title={projectDir ?? undefined}>
              {projectDir}
            </code>
          ) : (
            <span className="project-text muted">{t("尚未选择项目目录")}</span>
          )}
        </div>
        <button className="btn sm" onClick={() => void pickDir()}>
          {hasDir ? t("更换目录") : t("选择目录")}
        </button>
      </section>

      {/* L1 检查未通过（vp 缺失 / 版本过低 / 身份不对）：停用本页全部写入操作并引导到系统页。
          自检进行中不显示，避免每次启动闪一下警告条 */}
      {!vpReady && !ensureBusy ? (
        <OperationFeedback
          tone="warn"
          title={t("Vite+ 环境未就绪，本页写入操作已停用")}
          detail={ensure?.error ?? t("启动自检未通过。")}
          note={t(
            "固定 / 取消固定 / 安装等操作依赖全局 Vite+ CLI；请先到「系统」页完成安装或升级，然后点本页「刷新」重试。",
          )}
        />
      ) : null}

      {ops.busy ? (
        <OperationProgress
          label={t(ops.busy)}
          startedAt={ops.busySince}
          cancelled={ops.opCancelled}
          stage={ops.installStage}
          onCancel={() => void ops.cancelOp()}
        />
      ) : null}

      {ops.opError && !ops.busy ? (
        <OperationFeedback
          tone="error"
          title={t("操作失败：{label}", { label: t(ops.opError.label) })}
          detail={ops.opError.message}
          note={t("失败分类：{label}。{tip}", {
            label: t(ops.failureInfo?.label ?? "未知失败"),
            tip: t(ops.failureInfo?.tip ?? ""),
          })}
          actions={
            <button className="btn sm" onClick={() => void ops.retry()}>
              {t("重试")}
            </button>
          }
          onClose={ops.clearError}
        />
      ) : null}

      {/* 未选择项目目录时：主体遮罩提示，不发任何检测请求；选好目录后遮罩消失并自动开始检测 */}
      <div className={`project-body${hasDir ? "" : " is-masked"}`}>
        {!hasDir ? (
          <div className="project-mask">
            <span className="empty-state-icon">
              <Icon name="folder" size={22} />
            </span>
            <div className="empty-state-title">{t("请先选择项目")}</div>
            <div className="empty-state-desc">
              {t("本页只展示并修改所选项目的环境：解析 pin、固定版本、安装项目环境或依赖。")}
            </div>
            <button className="btn primary sm" onClick={() => void pickDir()}>
              {t("选择项目目录")}
            </button>
          </div>
        ) : null}
        <>
          <div className="status-cards">
            <StatusCard
              label={t("当前项目 Node")}
              icon={nodeMissing ? "alert" : TONE_ICON.ok}
              tone={nodeMissing ? "warn" : current?.node?.version ? "ok" : "neutral"}
              value={current?.node?.version ? displayVersion(current.node.version) : "—"}
              sub={
                nodeMissing
                  ? t("该版本尚未安装")
                  : t("来源：{source}", { source: current?.node?.source ?? "—" })
              }
              hint={current?.node?.source_path}
            />
            <StatusCard
              label={t("生效 pin")}
              icon="pin"
              tone={effectivePins.length ? "ok" : "neutral"}
              value={t("{count} 条", { count: effectivePins.length })}
              sub={effectivePins.length ? t("项目或其上层目录的固定") : t("未固定，使用全局默认")}
            />
            <StatusCard
              label={t("包管理器")}
              icon="sliders"
              tone={current?.package_manager?.version ? "ok" : "neutral"}
              value={
                current?.package_manager
                  ? `${current.package_manager.name ?? "—"} ${current.package_manager.version ?? ""}`.trim()
                  : "—"
              }
              sub={t("来源：{source}", { source: current?.package_manager?.source ?? "—" })}
            />
            <StatusCard
              label={t("托管模式")}
              icon="layers"
              tone={mode.tone}
              value={t(mode.label)}
              sub={t("项目根：{path}", {
                path: current?.node?.project_root ?? current?.package_manager?.project_root ?? "—",
              })}
            />
          </div>

          <div className="page-split">
            {/* 左栏：只列系统已安装版本，点按钮固定到当前项目 */}
            <div className="split-col split-main">
              <section className="panel project-version-panel">
                <div className="panel-head">
                  {t("系统已安装版本")}
                  <span className="tag plain">{t("操作仅作用于当前项目")}</span>
                </div>

                <div className="toolbar compact">
                  <span className="muted small">{t("写入目标")}</span>
                  <select
                    className="select"
                    style={{ width: 150 }}
                    value={pinTarget}
                    onChange={(e) => setPinTarget(e.target.value)}
                    title={t("点「固定到项目」时写入哪个文件 / 字段；自动时由 Vite+ 判断")}
                  >
                    {PIN_TARGETS.map((target) => (
                      <option key={target.id} value={target.id}>
                        {t(target.label)}
                      </option>
                    ))}
                  </select>
                  <span className="muted small">{t("需要新版本请先到「系统」页安装")}</span>
                </div>

                {/* L1 未通过时环境读取必然失败，根因已在页面顶部说明，这里不再重复 */}
                {loadError && vpReady ? (
                  <div className="inline-warn danger">
                    {t("项目环境读取失败：{error}", { error: loadError })}
                  </div>
                ) : null}

                {currentWarnings.length ? (
                  <div className="inline-warn">
                    {currentWarnings.map((warning) => t(warning)).join(t("；"))}
                  </div>
                ) : null}

                <div className="list-scroll">
                  {!installed && !loadError ? (
                    <SkeletonRows rows={6} />
                  ) : (
                    SELECTORS.map((s) => {
                      const items = s.isNode
                        ? (installed?.node ?? [])
                        : (installed?.package_managers?.[s.id] ?? []);
                      return (
                        <div className="major-group" key={s.id}>
                          <div className="major-head">
                            <span className="major-title">{s.label}</span>
                            <span className="major-bar" />
                            <span className="major-count">
                              {t("{count} 个", { count: items.length })}
                            </span>
                          </div>
                          <div className="list">
                            {items.length ? (
                              items.map((i) => {
                                const v = displayVersion(i.version);
                                const already = usedByProject(s.id, v);
                                return (
                                  <div className="list-row" key={`${s.id}-${v}`}>
                                    <span className="v">{v}</span>
                                    {i.default ? (
                                      <span className="tag ok">{t("系统默认")}</span>
                                    ) : null}
                                    {already ? (
                                      <span className="tag accent">{t("当前项目在用")}</span>
                                    ) : null}
                                    <div className="row-actions">
                                      {already ? null : (
                                        <button
                                          className="btn sm primary"
                                          disabled={!!ops.busy || !vpReady}
                                          title={t("把该版本写入当前项目的 pin 文件")}
                                          onClick={() => openPinDialog(s.id, v)}
                                        >
                                          {t("固定到项目")}
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                );
                              })
                            ) : (
                              <div className="list-row">
                                <span className="muted small">{t("系统未安装该工具的版本")}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="version-foot">
                  <span>
                    {installed
                      ? t("系统已安装 {count} 个版本", {
                          count:
                            (installed.node?.length ?? 0) +
                            ["pnpm", "npm", "yarn", "bun"].reduce(
                              (n, id) => n + (installed.package_managers?.[id]?.length ?? 0),
                              0,
                            ),
                        })
                      : t("正在读取已安装版本…")}
                  </span>
                  <span>
                    {pinReport
                      ? t("生效固定 {count} 项", { count: effectivePins.length })
                      : t("正在读取固定…")}
                  </span>
                </div>
              </section>
            </div>

            {/* 右栏：项目现状与次要操作 */}
            <aside className="split-col split-side">
              <section className="panel">
                <div className="panel-head">{t("当前项目环境")}</div>
                <div className="detail-list">
                  <div className="detail-row">
                    <span>Node</span>
                    <b>{current?.node?.version ? displayVersion(current.node.version) : "—"}</b>
                  </div>
                  <div className="detail-row">
                    <span>{t("来源")}</span>
                    <span className="ellipsis" title={current?.node?.source_path}>
                      {current?.node?.source ?? "—"}
                    </span>
                  </div>
                  <div className="detail-row">
                    <span>{t("状态")}</span>
                    <span>{nodeMissing ? t("版本未安装") : t("已安装")}</span>
                  </div>
                  <div className="detail-row">
                    <span>{t("包管理器")}</span>
                    <span className="ellipsis">
                      {current?.package_manager
                        ? `${current.package_manager.name ?? "—"} ${current.package_manager.version ?? ""}`
                        : "—"}
                    </span>
                  </div>
                  <div className="detail-row">
                    <span>{t("项目根")}</span>
                    <code className="path-text" title={current?.node?.project_root}>
                      {current?.node?.project_root ?? "—"}
                    </code>
                  </div>
                </div>
                {!current && !pinReport && !loadError ? <SkeletonRows rows={3} /> : null}
              </section>

              <section className="panel">
                <div className="panel-head">{t("生效的版本固定")}</div>
                <div className="detail-list">
                  {effectivePins.length ? (
                    effectivePins.map((e) => (
                      <div className="detail-row" key={`${e.path}-${e.kind}`}>
                        <span>{e.key}</span>
                        <span className="ellipsis" title={`${e.kind} @ ${e.path}`}>
                          <b>{e.value}</b>
                          <span className="muted small"> · {e.file}</span>
                          {e.depth > 0 ? <span className="tag warn">{t("上层目录")}</span> : null}
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="detail-row">
                      <span>—</span>
                      <span className="muted">
                        {t("未发现 pin 文件，vp 会沿上层查找或使用全局默认。")}
                      </span>
                    </div>
                  )}
                </div>
                {nodeMissing ? (
                  <div className="inline-warn danger">
                    {t("项目固定到 {version}，但该版本尚未安装。请先到「系统」页安装该版本。", {
                      version: displayVersion(current?.node?.version ?? ""),
                    })}
                  </div>
                ) : null}
                {pinReport?.conflicts.length ? (
                  <div className="inline-warn danger">
                    {t("固定冲突：")}
                    {pinReport.conflicts
                      .map((c) => `${c.key} = ${c.values.join(" / ")}（${c.dir}）`)
                      .join(t("；"))}
                  </div>
                ) : null}
                {pmMismatch ? (
                  <div className="inline-warn">
                    {t(
                      "系统优先模式下实际运行的 {pm} {actual} 与固定值 {pinned} 不一致：Vite+ 1.8.0 不会强制切换系统包管理器。",
                      {
                        pm: pmName ?? "—",
                        actual: pinnedPm ?? "—",
                        pinned: pinnedPmEntry!.value,
                      },
                    )}
                  </div>
                ) : null}
                {pinReport?.warnings.length ? (
                  <div className="inline-warn">
                    {pinReport.warnings.map((warning) => t(warning)).join(t("；"))}
                  </div>
                ) : null}
              </section>

              <section className="panel">
                <div className="panel-head">{t("取消项目固定")}</div>
                <div className="panel-actions">
                  <select
                    className="select"
                    style={{ width: 138 }}
                    value={unpinScope}
                    onChange={(e) => setUnpinScope(e.target.value)}
                    title={t("留空 = 同时移除 Node 与包管理器固定")}
                  >
                    <option value="">{t("范围：全部")}</option>
                    <option value="node">{t("范围：node")}</option>
                    <option value="pm">{t("范围：包管理器")}</option>
                    <option value="pnpm">pnpm</option>
                    <option value="npm">npm</option>
                    <option value="yarn">yarn</option>
                    <option value="bun">bun</option>
                  </select>
                  <select
                    className="select"
                    style={{ width: 138 }}
                    value={unpinTarget}
                    onChange={(e) => setUnpinTarget(e.target.value)}
                    title={t("只移除指定来源里的固定，留空则由 Vite+ 自动判断")}
                  >
                    {PIN_TARGETS.map((target) => (
                      <option key={target.id} value={target.id}>
                        {t("来源：{source}", { source: t(target.label) })}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn sm danger"
                    disabled={!!ops.busy || !vpReady}
                    onClick={() => void doUnpin()}
                  >
                    <Icon name="x" size={13} />
                    {t("取消固定")}
                  </button>
                </div>
              </section>

              {vpPlusVisible && (
                <section className="panel">
                  <div className="panel-head">{t("Vite+ 依赖同步")}</div>
                  <div className="detail-list">
                    <div className="detail-row">
                      <span>{t("当前 vite-plus")}</span>
                      <b
                        title={
                          vpPlusState
                            ? `${vpPlusState.vite_plus_slot ?? "devDependencies"} · ${vpPlusState.manifest}`
                            : undefined
                        }
                      >
                        {vpPlusState
                          ? (vpPlusState.vite_plus_value ??
                            (vpPlusState.has_vite_plus ? "—" : t("未声明")))
                          : "—"}
                      </b>
                    </div>
                    <div className="detail-row">
                      <span>{t("当前 core")}</span>
                      <b>{vpPlusState?.core_version ?? "—"}</b>
                    </div>
                    <div className="detail-row">
                      <span>{t("最新版本")}</span>
                      <b
                        title={
                          vpSyncTargetCore
                            ? t("配套 core {core}", { core: vpSyncTargetCore })
                            : undefined
                        }
                      >
                        {vpSyncTarget
                          ? vpSyncTargetCore
                            ? `${vpSyncTarget} · core ${vpSyncTargetCore}`
                            : t("{version}（core 待获取）", { version: vpSyncTarget })
                          : "—"}
                      </b>
                    </div>
                    <div className="detail-row">
                      <span>{t("数据源")}</span>
                      <span className="ellipsis">{vpPlusVersions?.source_label ?? "—"}</span>
                    </div>
                  </div>
                  <div className="panel-actions">
                    {vpPlusNoDeps ? (
                      <button
                        className="btn sm primary"
                        disabled={!!ops.busy || !vpReady}
                        title={t("执行官方迁移 vp migrate --no-interactive，把项目接入 vite-plus")}
                        onClick={() => void doVpMigrate()}
                      >
                        <Icon name="plus" size={13} />
                        {t("接入 vite-plus")}
                      </button>
                    ) : vpPlusVersionState === "behind" ? (
                      <button
                        className="btn sm primary"
                        disabled={!!ops.busy || !vpReady || !vpPlusState || !vpSyncTargetCore}
                        title={t(
                          "对齐 package.json 中的 vite-plus 与 vite / overrides.vite 到本机 CLI 版本{target}",
                          {
                            target: vpSyncTarget
                              ? t("（{version} · core {core}）", {
                                  version: vpSyncTarget,
                                  core: vpSyncTargetCore ?? "—",
                                })
                              : "",
                          },
                        )}
                        onClick={() => void doVpSync()}
                      >
                        <Icon name="refresh" size={13} />
                        {vpSyncTarget
                          ? t("更新到 {version}", { version: vpSyncTarget })
                          : t("更新到最新")}
                      </button>
                    ) : null}
                    <button
                      className="btn sm ghost"
                      disabled={!!ops.busy}
                      title={t("重新获取 vite-plus 远端版本列表")}
                      onClick={() => setVpPlusForce(Date.now())}
                    >
                      <Icon name="refresh" size={13} />
                    </button>
                  </div>
                  {vpPlusStateError ? (
                    <div className="inline-warn danger">
                      {t("Vite+ 依赖读取失败：{error}", { error: vpPlusStateError })}
                    </div>
                  ) : null}
                  {vpPlusVersionsError ? (
                    <div className="inline-warn danger">
                      {t("vite-plus 版本列表获取失败：{error}", { error: vpPlusVersionsError })}
                      {vpPlusVersions ? t("（以下信息来自本地缓存）") : ""}
                    </div>
                  ) : null}
                  {vpPlusNoDeps ? (
                    <div className="inline-warn">
                      {t(
                        "当前项目未接入 vite-plus：package.json 未声明 vite-plus，vite / overrides.vite 也未使用 @voidzero-dev/vite-plus-core 别名。可点「接入 vite-plus」执行官方迁移（vp migrate --no-interactive）。",
                      )}
                    </div>
                  ) : null}
                  {vpPlusVersionState === "ahead" ? (
                    <div className="inline-warn">
                      {t(
                        "项目声明的 vite-plus 版本（{project}）高于本机 CLI（v{local}）。请先把「系统」页的 Vite+ 升级到不低于项目声明的版本再做同步；这里不把项目降级回旧版本。",
                        {
                          project: projectVpPlusVersion ?? "—",
                          local: vpSyncTarget ?? "—",
                        },
                      )}
                    </div>
                  ) : null}
                  <div className="hint">
                    {t(
                      "独立于运行时版本管理：只更新 package.json 中的 vite-plus 与 vite / overrides.vite，其它依赖不动；写入前自动备份，完成后需点「安装项目依赖」生效。",
                    )}
                  </div>
                </section>
              )}

              <section className="panel">
                <div className="panel-head">{t("安装到当前项目")}</div>
                <div className="panel-actions">
                  <button
                    className="btn sm"
                    disabled={!!ops.busy || !vpReady}
                    onClick={() => void doInstallProjectEnv()}
                    title={t(
                      "vp env install：按项目的 pin / packageManager 一次性装齐 Node.js 与包管理器",
                    )}
                  >
                    <Icon name="download" size={13} />
                    {t("安装项目环境")}
                  </button>
                  <button
                    className="btn sm"
                    disabled={!!ops.busy || !vpReady}
                    onClick={() => void doInstallProjectDeps()}
                    title={t("vp install：按 package.json 安装依赖，不改 Node / 包管理器版本")}
                  >
                    <Icon name="package" size={13} />
                    {t("安装项目依赖")}
                  </button>
                </div>
                <div className="hint">
                  {t("按项目固定装齐环境，或安装 package.json 依赖；新版本请先在「系统」页安装。")}
                </div>
              </section>

              {projectCopies.length ? (
                <section className="panel">
                  <div className="panel-head">{t("项目内 vp CLI 副本")}</div>
                  <div className="detail-list">
                    {projectCopies.map((c) => (
                      <div className="detail-row" key={c.path}>
                        <span>{c.version ? `v${c.version}` : t("副本")}</span>
                        <code className="path-text" title={c.path}>
                          {c.path}
                        </code>
                      </div>
                    ))}
                  </div>
                  <div className="hint">{t("位于项目依赖中，不属于全局 CLI。")}</div>
                </section>
              ) : null}
            </aside>
          </div>
        </>
      </div>

      {pinDialog ? (
        <div className="backdrop" role="dialog" aria-modal="true" aria-label={t("固定到项目")}>
          <div className="modal sm">
            <div className="modal-head">
              <div>
                <h3 className="modal-title">{t("固定到项目")}</h3>
                <p className="modal-desc">
                  {t("同时固定 Node.js 与包管理器，写入完整 Vite+ 配置。")}
                </p>
              </div>
            </div>
            <div className="modal-body">
              <div className="field">
                <label className="field-label" htmlFor="pin-node-version">
                  {t("Node.js 版本")}
                </label>
                <select
                  id="pin-node-version"
                  className="select"
                  value={pinDialog.nodeVersion}
                  onChange={(e) =>
                    setPinDialog((prev) => (prev ? { ...prev, nodeVersion: e.target.value } : prev))
                  }
                >
                  {!installed?.node?.length ? (
                    <option value="">{t("暂无已安装版本")}</option>
                  ) : null}
                  {(installed?.node ?? []).map((item) => {
                    const version = displayVersion(item.version);
                    return (
                      <option key={version} value={version}>
                        {version}
                        {item.default ? t("（系统默认）") : ""}
                      </option>
                    );
                  })}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="pin-pm-name">
                  {t("包管理器类型")}
                </label>
                <select
                  id="pin-pm-name"
                  className="select"
                  value={pinDialog.pmName}
                  onChange={(e) => {
                    const pmName = e.target.value;
                    const preferred =
                      current?.package_manager?.name?.toLowerCase() === pmName
                        ? current.package_manager.version
                        : null;
                    setPinDialog((prev) =>
                      prev
                        ? {
                            ...prev,
                            pmName,
                            pmVersion: preferredInstalledVersion(
                              installed?.package_managers?.[pmName],
                              preferred,
                            ),
                          }
                        : prev,
                    );
                  }}
                >
                  {SELECTORS.filter((s) => !s.isNode).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="pin-pm-version">
                  {t("包管理器版本")}
                </label>
                <select
                  id="pin-pm-version"
                  className="select"
                  value={pinDialog.pmVersion}
                  onChange={(e) =>
                    setPinDialog((prev) => (prev ? { ...prev, pmVersion: e.target.value } : prev))
                  }
                >
                  {!installed?.package_managers?.[pinDialog.pmName]?.length ? (
                    <option value="">{t("暂无已安装版本")}</option>
                  ) : null}
                  {(installed?.package_managers?.[pinDialog.pmName] ?? []).map((item) => {
                    const version = displayVersion(item.version);
                    return (
                      <option key={version} value={version}>
                        {version}
                        {item.default ? t("（系统默认）") : ""}
                      </option>
                    );
                  })}
                </select>
              </div>
              <div className="hint">
                {t(
                  "将补齐 devEngines、engines.node 与顶层 packageManager，并同步已有的 volta 等版本字段。写入目标：{target}{nodeFile}",
                  {
                    target: t(
                      PIN_TARGETS.find((target) => target.id === pinTarget)?.label ?? "自动",
                    ),
                    nodeFile:
                      pinTarget === "node-version" || pinTarget === "nvmrc"
                        ? t("；同时写入对应 Node 文本文件。")
                        : t("。"),
                  },
                )}
              </div>
            </div>
            <div className="modal-foot">
              <button className="btn ghost" onClick={() => setPinDialog(null)}>
                {t("取消")}
              </button>
              <button
                className="btn primary"
                disabled={
                  !!ops.busy || !pinDialog.nodeVersion || !pinDialog.pmName || !pinDialog.pmVersion
                }
                onClick={() => void doPinVersion(pinDialog)}
              >
                <Icon name="pin" size={13} />
                {t("固定到项目")}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* vp migrate 弹窗：完整流式展示官方迁移的每一步输出 */}
      {migrateOpen ? (
        <div className="backdrop" role="dialog" aria-modal="true" aria-label={t("接入 vite-plus")}>
          <div className="modal lg vp-upgrade-modal">
            <div className="modal-head">
              <div>
                <h3 className="modal-title">{t("接入 vite-plus（vp migrate）")}</h3>
                <p className="modal-desc">
                  {t(
                    "正在项目目录执行 vp migrate --no-interactive：依赖改写、配置与锁文件由 vp 官方完成，下方实时显示完整过程，可随时取消。",
                  )}
                </p>
              </div>
            </div>
            <div className="modal-body">
              {migrateRunning ? (
                <OperationProgress
                  label="vp migrate"
                  startedAt={migrateStartedAt}
                  onCancel={() => void cancelMigrate()}
                  cancelled={migrateCancelled}
                  stage={
                    migrateStage
                      ? { phase: migrateStage.phase, message: migrateStage.message }
                      : null
                  }
                />
              ) : migrateFinished ? (
                <div className={`vp-upgrade-result ${migrateFinished.ok ? "ok" : "warn"}`}>
                  {migrateFinished.ok
                    ? t("迁移完成，请点「安装项目依赖」使新依赖生效。")
                    : migrateFinished.cancelled
                      ? t("已取消迁移。")
                      : t("迁移失败，可查看下方输出定位原因。")}
                </div>
              ) : null}
              <pre
                className={
                  migrateLines.length ? "console vp-upgrade-log" : "console empty vp-upgrade-log"
                }
                ref={migrateLogRef}
              >
                {migrateLines.length
                  ? migrateLines.join("\n")
                  : migrateFinished?.text
                    ? migrateFinished.text
                    : migrateRunning
                      ? t("正在启动 vp migrate，等待输出…")
                      : t("暂无输出")}
              </pre>
            </div>
            <div className="modal-foot">
              <div className="modal-foot-side">
                <button
                  className="btn ghost sm"
                  disabled={!migrateLines.length}
                  onClick={() =>
                    void navigator.clipboard?.writeText(migrateLines.join("\n")).catch(() => {})
                  }
                >
                  {t("复制日志")}
                </button>
              </div>
              {migrateRunning ? null : (
                <button
                  className="btn primary"
                  onClick={() => {
                    setMigrateOpen(false);
                    void refreshVpPlusState();
                    void refresh(true);
                  }}
                >
                  {t("关闭")}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
