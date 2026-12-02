import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import {
  envPathAudit,
  errText,
  openUrl,
  vpCancel,
  vpEnvClean,
  vpEnvDefault,
  vpEnvInstall,
  vpEnvList,
  vpEnvListRemote,
  vpEnvMode,
  vpEnvSetup,
  vpEnvUninstall,
  VP_STATUS_EVENT,
  vpUpgrade,
  vpSelfCheck,
  vpVersion,
  type PathAudit,
  type RemoteSourceInfo,
  type VpSelfCheck,
  type VpEnsureResult,
  type VpInstalledItem,
  type VpListResult,
  type VpRemoteItem,
  type VpRemoteResult,
  type VpStatusPayload,
} from "../lib/api";
import { displayVersion, groupByMajor, parseSemver } from "../lib/version";
import { isNodeSpec } from "../lib/spec";
import {
  REMOTE_RETRY_MS,
  REMOTE_SLOW_MS,
  SELECTORS,
  SkeletonRows,
  TTL_LOCAL,
  TTL_REMOTE,
  clock,
  envRevision,
  filterNodeRemote,
  isNewerRemote,
  readRemoteCache,
  readInstalledCache,
  sameSnapshot,
  shimInfo,
  specFor,
  summarizeOp,
  useVpOps,
  writeInstalledCache,
  writeRemoteCache,
  type Notify,
} from "../lib/envShared";
import type { StatusTone } from "./StatusCard";
import ConsolePanel from "./ConsolePanel";
import Icon from "./Icon";
import { OperationFeedback, OperationProgress } from "./OperationFeedback";
import { useI18n } from "../lib/i18n";

interface Props {
  vpPath: string | null;
  notify: Notify;
  /** App 启动自检结果；系统页不接收任何项目目录 */
  ensure: VpEnsureResult | null;
  ensureBusy: boolean;
  ensurePhase: VpStatusPayload | null;
  onRecheck: () => void;
  onRepair: () => void;
}

async function confirm(message: string, title: string): Promise<boolean> {
  try {
    return await ask(message, { title, kind: "warning" });
  } catch {
    return typeof window !== "undefined" && window.confirm(message);
  }
}

/**
 * 系统页：左栏系统信息 / 全局配置，右栏版本安装与管理。
 * 不接收 projectDir，也不调用 `vp env current`（即使不传 cwd，vp 也会按进程工作目录
 * 解析 pin），只读取 vpEnvList 与 envPathAudit 两个与目录无关的数据源。
 */
export default function SystemView({
  vpPath,
  notify,
  ensure,
  ensureBusy,
  ensurePhase,
  onRecheck,
  onRepair,
}: Props) {
  const { t } = useI18n();
  const translateOpLabel = useCallback(
    (label: string) => {
      const dynamic = label.match(/^(安装|设为系统默认|卸载) (.+)$/);
      return dynamic ? t(`${dynamic[1]} {spec}`, { spec: dynamic[2] }) : t(label);
    },
    [t],
  );

  // 先用上次成功的快照渲染（避免每次进页面都等 vp 命令），再在后台核对是否有变化
  const cacheKey = vpPath ?? "";
  const [cached] = useState(() => readInstalledCache(cacheKey));
  const [installed, setInstalled] = useState<VpListResult | null>(cached?.installed ?? null);
  const [pathAudit, setPathAudit] = useState<PathAudit | null>(cached?.pathAudit ?? null);
  const [remote, setRemote] = useState<VpRemoteResult | null>(null);
  const [remoteSource, setRemoteSource] = useState<RemoteSourceInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(cached?.at ?? null);
  const [envSection, setEnvSection] = useState<"installed" | "remote">("installed");
  const [remoteSelector, setRemoteSelector] = useState("node");
  const [ltsOnly, setLtsOnly] = useState(false);
  const [allRemote, setAllRemote] = useState(false);
  const [perMajor] = useState(3);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [remoteStartedAt, setRemoteStartedAt] = useState<number | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteCachedAt, setRemoteCachedAt] = useState<number | null>(null);
  // 当前 remote 数据对应的筛选组合：与 remoteKey 不一致时说明正在切换工具 / 范围
  const [remoteForKey, setRemoteForKey] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const resolved = ensure?.path ?? "";
  const version = ensure?.version ?? "";
  const ensureOk = !!ensure?.ok && !!ensure?.compliant;

  /* ------------------------------------------------- Vite+ 自身更新检测与升级 */

  // 后台静默检查 vp 是否有新版本（统一检测入口，远端结论后端 24h 缓存）；
  // 失败不打扰用户，保持该行原样
  const [upgradeCheck, setUpgradeCheck] = useState<VpSelfCheck | null>(null);
  const updateCheckedFor = useRef("");
  useEffect(() => {
    if (!ensureOk || !version) return;
    const key = `${vpPath ?? ""}|${version}`;
    if (updateCheckedFor.current === key) return;
    updateCheckedFor.current = key;
    setUpgradeCheck(null);
    let disposed = false;
    void vpSelfCheck(vpPath)
      .then((r) => {
        if (!disposed) setUpgradeCheck(r);
      })
      .catch(() => {
        /* 检查失败（网络 / 命令异常）时保持原样，不提示 */
      });
    return () => {
      disposed = true;
    };
  }, [ensureOk, version, vpPath]);

  // 升级弹窗：流式展示 vp upgrade 的每一行输出，避免“转圈圈”式黑盒等待
  const [upgraderOpen, setUpgraderOpen] = useState(false);
  const [upgradeLines, setUpgradeLines] = useState<string[]>([]);
  const [upgradeRunning, setUpgradeRunning] = useState(false);
  const [upgradeStartedAt, setUpgradeStartedAt] = useState<number | null>(null);
  const [upgradeCancelled, setUpgradeCancelled] = useState(false);
  const [upgradeFinished, setUpgradeFinished] = useState<{
    ok: boolean;
    cancelled: boolean;
    text: string;
    newVersion: string | null;
  } | null>(null);
  const [upgradeStage, setUpgradeStage] = useState<VpStatusPayload | null>(null);
  const upgradeLogRef = useRef<HTMLPreElement | null>(null);

  // 弹窗打开期间订阅后端的逐行输出事件（与启动自检共用 VP_STATUS_EVENT）
  useEffect(() => {
    if (!upgraderOpen) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<VpStatusPayload>(VP_STATUS_EVENT, (e) => {
      if (disposed || !e.payload?.message) return;
      setUpgradeStage(e.payload);
      setUpgradeLines((prev) => [...prev, e.payload.message]);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [upgraderOpen]);

  // 新输出到达时自动滚到底部
  useEffect(() => {
    const el = upgradeLogRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [upgradeLines]);

  const startUpgrade = async () => {
    setUpgraderOpen(true);
    setUpgradeLines([]);
    setUpgradeFinished(null);
    setUpgradeCancelled(false);
    setUpgradeStage(null);
    setUpgradeRunning(true);
    setUpgradeStartedAt(Date.now());
    try {
      const out = await vpUpgrade(vpPath);
      let newVersion: string | null = null;
      try {
        newVersion = await vpVersion(vpPath);
      } catch {
        /* 读不到新版本号时保持 null，仍按成功处理 */
      }
      setUpgradeFinished({ ok: true, cancelled: false, text: summarizeOp(out) || out, newVersion });
      notify(
        "success",
        t("Vite+ 已更新"),
        newVersion ? t("已升级到 v{version}", { version: newVersion }) : undefined,
      );
      // 升级后清除旧的检查结果，关闭弹窗重新检测时按新版本再查一次
      setUpgradeCheck(null);
      updateCheckedFor.current = "";
    } catch (e) {
      const text = errText(e);
      const cancelled = text.includes("取消");
      setUpgradeFinished({ ok: false, cancelled, text, newVersion: null });
      if (!cancelled) notify("error", t("Vite+ 更新失败"), text);
    } finally {
      setUpgradeRunning(false);
      setUpgradeStartedAt(null);
    }
  };

  const cancelUpgrade = async () => {
    setUpgradeCancelled(true);
    try {
      await vpCancel();
    } catch {
      /* 取消请求本身失败时，等待超时或命令自然结束 */
    }
  };

  const closeUpgrader = (recheck: boolean) => {
    setUpgraderOpen(false);
    if (recheck) onRecheck();
  };

  /** 解析到的 vp 是否为项目内副本（node_modules 等本地依赖）：
   *  这类副本无法 `vp upgrade` 自我升级，不提供升级入口，后端同样会拒绝 */
  const resolvedIsProjectCopy = !!pathAudit?.vp_candidates?.some(
    (c) => c.primary && c.scope === "project",
  );
  /** 语义化比较：只有 latest 严格大于当前版本才提供升级入口。
   *  防两类误判：registry 镜像滞后给出更旧的 latest、后端缓存里残留升级前的旧结论 */
  const latestIsNewer = (latest: string | null, current: string | null): boolean => {
    if (!latest || !current) return false;
    const [amaj, amin, apat] = parseSemver(latest);
    const [bmaj, bmin, bpat] = parseSemver(current);
    if (amaj !== bmaj) return amaj > bmaj;
    if (amin !== bmin) return amin > bmin;
    return apat > bpat;
  };
  const updateAvailable =
    !!upgradeCheck &&
    !upgradeCheck.up_to_date &&
    latestIsNewer(upgradeCheck.latest, upgradeCheck.current ?? version) &&
    !upgradeRunning &&
    !resolvedIsProjectCopy;
  /** 两条通道都没拿到结论：官方文案解析失败且 registry 兜底也失败 */
  const updateCheckUnavailable =
    !!upgradeCheck &&
    !upgradeCheck.latest &&
    !upgradeCheck.up_to_date &&
    !!upgradeCheck.check_error;

  /** 手动重查（绕过「同一版本只查一次」的守卫），检查失败后给用户一条重试路径 */
  const recheckUpdate = () => {
    updateCheckedFor.current = "";
    setUpgradeCheck(null);
    void vpSelfCheck(vpPath)
      .then((r) => setUpgradeCheck(r))
      .catch(() => setUpgradeCheck(null));
  };

  /* ------------------------------------------------------------ 数据读取 */

  // 快照存在时视作已加载：短时间内切页不会重复拉取，后台核对只更新有变化的字段
  const loadedKeyRef = useRef(cached ? cacheKey : "");
  const loadedAtRef = useRef(cached?.at ?? 0);
  // 写入快照时的环境变更版本号；变过（例如在项目页安装了版本）就立即重新核对
  const loadedRevRef = useRef(cached?.rev ?? 0);
  const inflightRef = useRef<{ key: string; task: Promise<void> } | null>(null);
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(
    async (force = false) => {
      const key = vpPath ?? "";
      if (
        !force &&
        loadedKeyRef.current === key &&
        loadedRevRef.current === envRevision() &&
        Date.now() - loadedAtRef.current < TTL_LOCAL
      ) {
        return;
      }
      if (!force) {
        const running = inflightRef.current;
        if (running && running.key === key) return running.task;
      }
      const seq = ++refreshSeqRef.current;
      const task = (async () => {
        const [l, a] = await Promise.allSettled([vpEnvList(vpPath), envPathAudit(vpPath)]);
        if (seq !== refreshSeqRef.current) return;
        // 与快照一致时保留原引用，跳过整页重渲染；有变化才替换
        if (l.status === "fulfilled") {
          const next = l.value;
          setInstalled((prev) => (sameSnapshot(prev, next) ? prev : next));
        }
        if (a.status === "fulfilled") {
          const next = a.value;
          setPathAudit((prev) => (sameSnapshot(prev, next) ? prev : next));
        }
        if (l.status === "fulfilled") {
          // PATH 审计失败时沿用上一次的快照，避免把已有审计结果覆盖成空
          const audit = a.status === "fulfilled" ? a.value : readInstalledCache(key)?.pathAudit;
          writeInstalledCache(key, l.value, audit ?? null);
        }
        const failed = [l, a].find((r) => r.status === "rejected");
        setLoadError(failed && failed.status === "rejected" ? errText(failed.reason) : null);
        loadedKeyRef.current = key;
        loadedAtRef.current = Date.now();
        loadedRevRef.current = envRevision();
        setLastLoadedAt(Date.now());
      })();
      inflightRef.current = { key, task };
      try {
        await task;
      } finally {
        if (inflightRef.current?.task === task) inflightRef.current = null;
      }
    },
    [vpPath],
  );

  const remoteSeq = useRef(0);
  const remoteKeyRef = useRef<string | null>(null);
  const remoteFailedRef = useRef<{ key: string; at: number } | null>(null);
  const remoteAtRef = useRef(0);
  const remoteKey = `${remoteSelector}|${ltsOnly ? 1 : 0}|${allRemote ? 1 : 0}`;

  const loadRemote = useCallback(
    async (force = false) => {
      const key = remoteKey;
      if (!force && remoteKeyRef.current === key && Date.now() - remoteAtRef.current < TTL_REMOTE) {
        return;
      }
      const failed = remoteFailedRef.current;
      if (!force && failed && failed.key === key && Date.now() - failed.at < REMOTE_RETRY_MS) {
        return;
      }
      const seq = ++remoteSeq.current;
      // 有本地缓存就先渲染（标注数据时间），再拉新数据，避免每次进页面都干等网络
      const cached = readRemoteCache(key);
      if (cached && remoteForKey !== key) {
        setRemote(cached.data);
        setRemoteSource(cached.source ?? null);
        setRemoteCachedAt(cached.at);
      }
      setLoadingRemote(true);
      setRemoteError(null);
      setRemoteStartedAt(Date.now());
      try {
        const env = await vpEnvListRemote(vpPath, remoteSelector, ltsOnly, allRemote);
        if (seq !== remoteSeq.current) return;
        setRemote(env.data);
        setRemoteSource(env.source);
        setRemoteForKey(key);
        writeRemoteCache(key, env.data, env.source);
        remoteKeyRef.current = key;
        remoteAtRef.current = Date.now();
        remoteFailedRef.current = null;
        setRemoteCachedAt(Date.now());
        // 镜像获胜时向官方源做新鲜度校验：镜像可能同步滞后，官方更新就替换
        if (env.source.id !== "official") {
          void vpEnvListRemote(vpPath, remoteSelector, ltsOnly, allRemote, "official")
            .then((official) => {
              if (seq !== remoteSeq.current) return;
              if (isNewerRemote(env.data, official.data, remoteSelector)) {
                setRemote(official.data);
                setRemoteSource(official.source);
                writeRemoteCache(key, official.data, official.source);
                setRemoteCachedAt(Date.now());
              }
            })
            .catch(() => {
              /* 官方源不可达时保留镜像数据 */
            });
        }
      } catch (e) {
        if (seq !== remoteSeq.current) return;
        const fallback = readRemoteCache(key);
        if (fallback) {
          setRemote(fallback.data);
          setRemoteSource(fallback.source ?? null);
          setRemoteCachedAt(fallback.at);
        }
        setRemoteForKey(key);
        setRemoteError(errText(e));
        remoteFailedRef.current = { key, at: Date.now() };
      } finally {
        if (seq === remoteSeq.current) {
          setLoadingRemote(false);
          setRemoteStartedAt(null);
        }
      }
    },
    [vpPath, remoteKey, remoteSelector, ltsOnly, allRemote, remoteForKey],
  );

  const opNotify = useCallback<Notify>(
    (kind, title, text) => {
      let localizedTitle = t(title);
      if (title.endsWith(" 完成")) {
        localizedTitle = t("{label} 完成", {
          label: translateOpLabel(title.slice(0, -3)),
        });
      } else if (title.endsWith(" 失败")) {
        localizedTitle = t("{label} 失败", {
          label: translateOpLabel(title.slice(0, -3)),
        });
      }

      const retryHint =
        "可点击「重试」，或刷新后重新核对；若为安装中断，建议检查 vp env list，必要时执行 vp env clean。";
      const retrySuffix = `\n\n${retryHint}`;
      const localizedText = text?.endsWith(retrySuffix)
        ? `${text.slice(0, -retrySuffix.length)}\n\n${t(retryHint)}`
        : text
          ? t(text)
          : undefined;
      notify(kind, localizedTitle, localizedText);
    },
    [notify, t, translateOpLabel],
  );
  const ops = useVpOps(opNotify, () => refresh(true));

  useEffect(() => {
    if (ensureOk) void refresh(false);
  }, [ensureOk, refresh]);

  useEffect(() => {
    if (!ensureOk) return;
    const onFocus = () => {
      void refresh(false);
      if (envSection === "remote") void loadRemote(false);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [ensureOk, refresh, loadRemote, envSection]);

  useEffect(() => {
    if (ensureOk && envSection === "remote") void loadRemote(false);
  }, [ensureOk, envSection, loadRemote]);

  useEffect(() => {
    if (!ops.busy && !loadingRemote) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [ops.busy, loadingRemote]);

  /* ------------------------------------------------------------ 全局操作 */

  const doInstall = async (spec: string): Promise<boolean> => {
    ops.setLastInstallSpec(spec);
    const ok = await ops.runOp(
      t("安装 {spec}", { spec }),
      () => vpEnvInstall(spec, vpPath, null, remoteSource?.id),
      summarizeOp,
    );
    if (ok) {
      ops.setLastInstallSpec(null);
      void loadRemote(true);
    }
    if (!ok || !isNodeSpec(spec)) return ok;
    try {
      const list = await vpEnvList(vpPath);
      if ((list.node ?? []).some((i) => i.default)) return true;
      const v = spec.startsWith("node@") ? spec.slice(5) : spec;
      const yes = await confirm(
        t(
          "当前尚未设置系统默认 Node 版本。\n\n是否将 {version} 设为系统默认（vp env default）？所有未固定的目录都会使用它。",
          { version: v },
        ),
        t("设置系统默认 Node 版本"),
      );
      if (yes)
        await ops.runOp(t("设为系统默认 {spec}", { spec: v }), () =>
          vpEnvDefault(v, false, vpPath),
        );
    } catch {
      /* 默认版本检测失败不影响安装结果 */
    }
    return true;
  };

  const doUninstall = async (spec: string) => {
    const ok = await confirm(
      t("确定卸载 {spec} 吗？该版本会被删除，依赖它的项目需要重新固定。", { spec }),
      t("卸载版本"),
    );
    if (!ok) return;
    await ops.runOp(t("卸载 {spec}", { spec }), () => vpEnvUninstall(spec, vpPath));
    void loadRemote(true);
  };

  const doSetDefault = (spec: string) =>
    ops.runOp(t("设为系统默认 {spec}", { spec }), () => vpEnvDefault(spec, false, vpPath));

  const doUnsetDefault = async () => {
    const ok = await confirm(
      t("将清除系统默认版本设置，之后由 Vite+ 自行解析。"),
      t("清除系统默认版本"),
    );
    if (ok) await ops.runOp(t("清除系统默认版本"), () => vpEnvDefault(null, true, vpPath));
  };

  const doClean = async () => {
    const ok = await confirm(
      t(
        "将删除未被项目使用的托管运行时与包管理器缓存。当前使用中与配置为默认的版本会保留，确定继续吗？",
      ),
      t("清理未使用的安装"),
    );
    if (ok) {
      const done = await ops.runOp(t("清理未使用的安装"), () => vpEnvClean(null, vpPath));
      // 清理会删掉未使用的版本，远端列表的「已安装」标记需要一起刷新
      if (done && remote) void loadRemote(true);
    }
  };

  const doRefreshShims = async () => {
    const done = await ops.runOp(t("刷新 shims"), () => vpEnvSetup(true, false), summarizeOp);
    if (done) {
      notify("info", t("shims 已刷新"), t("需新开终端或重启应用，让新的 PATH 生效。"));
    }
  };

  const doMode = async (managed: boolean) => {
    const ok = await confirm(
      t("将全局切换到{mode}。\n\n这会修改 shell 配置，影响之后新开的终端。确定继续吗？", {
        mode: managed ? t("Vite+ 托管模式") : t("系统优先模式"),
      }),
      t("切换托管模式"),
    );
    if (!ok) return;
    const done = await ops.runOp(t(managed ? "切换到托管模式" : "切换到系统优先"), () =>
      vpEnvMode(managed, null, vpPath),
    );
    if (done) {
      notify("info", t("托管模式已切换"), t("需新开终端或重启应用后生效。"));
    }
  };

  const cleanAndRetryInstall = async (spec: string) => {
    ops.clearError();
    const ok = await ops.runOp(t("清理残留安装"), () => vpEnvClean(null, vpPath));
    if (ok) await doInstall(spec);
  };

  /* ------------------------------------------------------------ 派生数据 */

  const remoteItems: VpRemoteItem[] = useMemo(() => {
    if (!remote) return [];
    if (remoteSelector === "node") return filterNodeRemote(remote.node ?? []);
    return remote.package_managers?.[remoteSelector] ?? [];
  }, [remote, remoteSelector]);

  const groups = useMemo(
    () => groupByMajor(remoteItems, (i) => i.version, perMajor),
    [remoteItems, perMajor],
  );

  const defaultNodeVersion = installed?.node?.find((n) => n.default)?.version ?? null;
  const defaultPms = ["bun", "pnpm", "npm", "yarn"].flatMap((id) => {
    const item = installed?.package_managers?.[id]?.find((p) => p.default);
    return item ? [`${id} ${displayVersion(item.version)}`] : [];
  });
  const defaultPm = defaultPms.length ? defaultPms.join(" · ") : null;
  const installedNodeCount = installed?.node?.length ?? 0;
  const installedPmCount = ["pnpm", "npm", "yarn", "bun"].reduce(
    (n, id) => n + (installed?.package_managers?.[id]?.length ?? 0),
    0,
  );
  const nodeAudit = pathAudit?.tools.find((t) => t.tool === "node");
  const mode: { label: string; tone: StatusTone } = nodeAudit
    ? {
        label: nodeAudit.managed ? "Vite+ 托管" : "系统优先",
        tone: nodeAudit.managed ? "ok" : "warn",
      }
    : { label: "未读取", tone: "neutral" };
  const shim = shimInfo(pathAudit, mode);
  const vpCopies = pathAudit?.vp_candidates ?? [];
  /** 全局 vp CLI 副本：放到页面上方展示；项目内副本归到项目页 */
  const globalVpPath =
    vpCopies.find((c) => c.scope === "global" && c.primary)?.path ??
    vpCopies.find((c) => c.scope === "global")?.path ??
    resolved;
  const slowRemote =
    loadingRemote && remoteStartedAt !== null && now - remoteStartedAt > REMOTE_SLOW_MS;
  const remoteToolLabel = SELECTORS.find((s) => s.id === remoteSelector)?.label ?? remoteSelector;
  // 已展示的数据与当前筛选不一致 → 正在切换工具 / 版本范围
  const remotePending =
    envSection === "remote" &&
    remoteForKey !== remoteKey &&
    remoteFailedRef.current?.key !== remoteKey;
  const remoteSwitching = remotePending && !!remote;

  const head = (
    <div className="page-head">
      <div className="page-title-row">
        <span className="page-icon">
          <Icon name="layers" size={18} />
        </span>
        <div>
          <h2 className="page-title">{t("系统")}</h2>
          <p className="page-desc">
            {t("全局环境与版本管理 · 安装 / 卸载 / 系统默认都作用于整台机器")}
          </p>
          <p className="page-desc">
            {t("全局 vp CLI：")}
            <code className="path-text" title={globalVpPath || undefined}>
              {globalVpPath || t("未检测到")}
            </code>
          </p>
        </div>
      </div>
      <div className="page-actions">
        <span className={`status-pill ${ensureOk ? "ok" : ensureBusy ? "busy" : "warn"}`}>
          <span className="status-dot" />
          {ensureBusy ? t("检测中") : ensureOk ? t("环境就绪") : t("需要处理")}
        </span>
        <button className="btn ghost sm" onClick={onRecheck}>
          <Icon name="refresh" size={13} />
          {t("重新检测")}
        </button>
        <button className="btn ghost sm" onClick={() => void refresh(true)} disabled={!!ops.busy}>
          <Icon name="refresh" size={13} />
          {t("刷新")}
        </button>
      </div>
    </div>
  );

  if (ensureBusy || !ensure) {
    return (
      <div className="env-view flow-view">
        {head}
        <div className="env-health busy">
          <span className="spinner dark" />
          <div className="env-health-body">
            <div className="env-health-title">{t("正在检查 Vite+ 环境")}</div>
            <div className="env-health-desc">
              {ensurePhase
                ? t(ensurePhase.message)
                : t("正在检测是否已安装、版本是否满足最低要求…")}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!ensureOk) {
    return (
      <div className="env-view flow-view">
        {head}
        <OperationFeedback
          tone="warn"
          title={t("需要补全 Vite+ 运行环境")}
          detail={`${ensure.error ?? t("启动自检未通过。")}${ensure.log ? `\n\n${ensure.log}` : ""}`}
          note={t("这是 Vite+ 缺失或版本过低时的可用性修复，只用于让本客户端能够工作。")}
          actions={
            <button className="btn primary sm" onClick={onRepair} disabled={ensureBusy}>
              {t("补全运行环境")}
            </button>
          }
        />
        <div className="card" style={{ padding: 16 }}>
          <h4 className="section-title">{t("手动安装 / 升级")}</h4>
          <div className="vp-install-cmd">
            <span className="vp-install-label">Windows PowerShell</span>
            <code>irm https://vite.plus/ps1 | iex</code>
          </div>
          <div className="vp-install-cmd">
            <span className="vp-install-label">{t("已安装但版本过低")}</span>
            <code>vp upgrade</code>
          </div>
          <div className="toolbar" style={{ marginTop: 10, marginBottom: 0 }}>
            <button className="btn" onClick={() => void openUrl("https://viteplus.dev/guide/")}>
              {t("打开安装指南")}
            </button>
            <button className="btn" onClick={onRecheck} disabled={ensureBusy}>
              {t("已完成，重新检测")}
            </button>
          </div>
          <p className="hint">{t("升级 Vite+ 请直接在命令行执行 vp upgrade。")}</p>
        </div>
      </div>
    );
  }

  const renderInstalledRow = (selector: string, item: VpInstalledItem) => {
    const v = displayVersion(item.version);
    return (
      <div className="list-row" key={`${selector}-${v}`}>
        <span className="v">{v}</span>
        {/* 不展示 vp env list 的 current 标记：它按进程工作目录解析（可能命中某个项目的
            pin），并不代表“整机当前”；系统页只认 default（全局默认）这一确定性标记 */}
        {item.default ? <span className="tag ok">{t("系统默认")}</span> : null}
        <div className="row-actions">
          <button
            className="btn sm"
            disabled={!!ops.busy || item.default}
            title={t("vp env default：写入全局默认，所有未固定的目录都会解析到这个版本")}
            onClick={() => void doSetDefault(specFor(selector, v, false))}
          >
            {t("设为系统默认")}
          </button>
          <button
            className="btn sm danger"
            disabled={!!ops.busy}
            onClick={() => void doUninstall(specFor(selector, v, true))}
          >
            {t("卸载")}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="env-view system-fixed">
      <div className="system-layout">
        {/* 左栏：系统标题与状态 + 系统信息 + 全局配置 + 维护 */}
        <div className="system-col system-col-left">
          <section className="panel system-head-panel">
            <div className="panel-head">
              <Icon name="layers" size={15} />
              {t("系统")}
              <span className={`status-pill ${ensureOk ? "ok" : ensureBusy ? "busy" : "warn"}`}>
                <span className="status-dot" />
                {ensureBusy ? t("检测中") : ensureOk ? t("环境就绪") : t("需要处理")}
              </span>
            </div>
            <code className="path-text system-cli-path" title={globalVpPath || undefined}>
              {t("全局 vp CLI · {path}", { path: globalVpPath || t("未检测到") })}
            </code>
            <div className="system-actions">
              <button className="btn ghost sm" onClick={onRecheck}>
                <Icon name="refresh" size={13} />
                {t("重新检测")}
              </button>
              <button
                className="btn ghost sm"
                onClick={() => void refresh(true)}
                disabled={!!ops.busy}
              >
                <Icon name="refresh" size={13} />
                {t("刷新")}
              </button>
            </div>
          </section>
          <section className="panel">
            <div className="panel-head">{t("系统信息")}</div>
            <div className="detail-list">
              <div className="detail-row">
                <span>Vite+ CLI</span>
                <span className="vp-cli-version">
                  <b>{version ? `v${version}` : t("未就绪")}</b>
                  {updateAvailable ? (
                    <button
                      className="btn primary sm"
                      title={t(
                        upgradeCheck?.latest_source === "registry"
                          ? "vp upgrade：官方检查本次不可用，最新版本取自 npm registry；升级会重新下载 / 安装组件，弹窗中可看到实时进度"
                          : "vp upgrade：升级会重新下载 / 安装 npm、pnpm 等组件，耗时较长，弹窗中可看到实时进度",
                      )}
                      onClick={() => void startUpgrade()}
                    >
                      {t("可更新 · v{version}", { version: upgradeCheck!.latest ?? "" })}
                    </button>
                  ) : resolvedIsProjectCopy && !upgradeCheck?.up_to_date ? (
                    <span className="muted small">
                      {t("解析到项目内副本，请安装全局 CLI 后再升级")}
                    </span>
                  ) : updateCheckUnavailable ? (
                    <span className="muted small">
                      {t("暂时无法检查更新，可在命令行执行 vp upgrade")}
                      <button className="btn ghost sm" onClick={recheckUpdate}>
                        {t("重试")}
                      </button>
                    </span>
                  ) : null}
                </span>
              </div>
              <div className="detail-row">
                <span>{t("托管 / Shim")}</span>
                <span className="system-info-value">{t(shim.label)}</span>
              </div>
              <div className="detail-row">
                <span>{t("全局默认 Node")}</span>
                <b>{defaultNodeVersion ? displayVersion(defaultNodeVersion) : t("未设置")}</b>
              </div>
              <div className="detail-row">
                <span>{t("默认包管理器")}</span>
                <span className="ellipsis">{defaultPm ?? t("未设置")}</span>
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">{t("全局配置一览")}</div>
            <div className="detail-list">
              <div className="detail-row">
                <span>{t("shim 目录")}</span>
                <code className="path-text" title={pathAudit?.shim_dir}>
                  {pathAudit?.shim_dir ?? "—"}
                </code>
              </div>
              <div className="detail-row">
                <span>{t("PATH 首命中")}</span>
                <code className="path-text" title={nodeAudit?.hits[0]}>
                  {nodeAudit?.hits[0] ?? t("未命中")}
                </code>
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">{t("工具解析路径")}</div>
            <div className="detail-list">
              {SELECTORS.map((s) => {
                const tool = pathAudit?.tools.find((x) => x.tool === s.id);
                const hit = tool?.hits[0] ?? tool?.shim_path ?? null;
                return (
                  <div className="detail-row" key={s.id}>
                    <span>{s.label}</span>
                    <code className="path-text" title={hit ?? undefined}>
                      {pathAudit ? (hit ?? t("未命中")) : t("读取中…")}
                    </code>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">{t("托管与维护")}</div>
            <div className="system-actions">
              <button
                className="btn sm"
                disabled={!!ops.busy}
                onClick={() => void doMode(!mode.label.includes("托管"))}
              >
                {t(mode.label.includes("托管") ? "关闭托管 (off)" : "开启托管 (on)")}
              </button>
              <button
                className="btn sm"
                disabled={!!ops.busy}
                onClick={() => void doRefreshShims()}
              >
                {t("刷新 shims")}
              </button>
              <button className="btn sm" disabled={!!ops.busy} onClick={() => void doClean()}>
                {t("清理缓存")}
              </button>
              <button
                className="btn sm"
                disabled={!!ops.busy}
                onClick={() => void doUnsetDefault()}
              >
                {t("取消系统默认")}
              </button>
            </div>
            <div className="muted small">
              {t("当前：{mode} · {shim} · 刷新于 {time}", {
                mode: t(mode.label),
                shim: t(shim.label),
                time: clock(lastLoadedAt),
              })}
            </div>
          </section>

          {loadError ? (
            <div className="alert-panel tone-danger" role="alert">
              <span className="alert-icon" aria-hidden="true">
                <Icon name="alert" size={15} />
              </span>
              <div className="alert-body">
                <div className="alert-title">{t("环境数据读取失败")}</div>
                <div className="alert-desc">{loadError}</div>
              </div>
              <div className="alert-actions">
                <button className="btn sm" onClick={() => void refresh(true)} disabled={!!ops.busy}>
                  {t("重试")}
                </button>
              </div>
            </div>
          ) : null}

          {pathAudit?.warnings.length ? (
            <div className="alert-panel tone-warn" role="alert">
              <span className="alert-icon" aria-hidden="true">
                <Icon name="alert" size={15} />
              </span>
              <div className="alert-body">
                <div className="alert-title">
                  {t("PATH / shim 审计发现 {count} 项", { count: pathAudit.warnings.length })}
                </div>
                <div className="alert-desc">
                  {pathAudit.warnings.map((warning) => t(warning)).join(t("；"))}
                </div>
              </div>
              <div className="alert-actions">
                <button
                  className="btn sm"
                  onClick={() => void doRefreshShims()}
                  disabled={!!ops.busy}
                >
                  {t("刷新 shims")}
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* 右栏：版本安装与管理（含操作进度、反馈与输出），占满整个右侧 */}
        <div className="system-col system-col-right">
          {ops.busy ? (
            <OperationProgress
              label={ops.busy}
              startedAt={ops.busySince}
              cancelled={ops.opCancelled}
              stage={ops.installStage}
              onCancel={() => void ops.cancelOp()}
            />
          ) : null}

          {ops.opError && !ops.busy ? (
            <OperationFeedback
              tone="error"
              title={t("操作失败：{label}", { label: ops.opError.label })}
              detail={ops.opError.message}
              note={t("失败分类：{label}。{tip}", {
                label: t(ops.failureInfo?.label ?? "未知失败"),
                tip: t(ops.failureInfo?.tip ?? ""),
              })}
              actions={
                <>
                  <button className="btn sm" onClick={() => void ops.retry()}>
                    {t("重试")}
                  </button>
                  {ops.lastInstallSpec ? (
                    <button
                      className="btn sm"
                      onClick={() => void cleanAndRetryInstall(ops.lastInstallSpec!)}
                    >
                      {t("清理残留并重试")}
                    </button>
                  ) : null}
                </>
              }
              onClose={ops.clearError}
            />
          ) : null}

          {ops.opResult && !ops.busy ? (
            <OperationFeedback
              tone="success"
              title={t("已完成：{label}", { label: ops.opResult.label })}
              detail={ops.opResult.text || t("命令执行成功（无输出）")}
              onClose={ops.clearResult}
            />
          ) : null}

          <section className="panel system-version-panel">
            <div className="panel-head">
              {t("版本安装与管理")}
              <span className="tag plain">{t("作用范围：整台机器")}</span>
            </div>

            <div className="segmented" role="tablist" aria-label={t("版本视图")}>
              <button
                role="tab"
                aria-selected={envSection === "installed"}
                className={envSection === "installed" ? "active" : ""}
                onClick={() => setEnvSection("installed")}
              >
                {t("已安装（{count}）", { count: installedNodeCount + installedPmCount })}
              </button>
              <button
                role="tab"
                aria-selected={envSection === "remote"}
                className={envSection === "remote" ? "active" : ""}
                onClick={() => setEnvSection("remote")}
              >
                {t("可安装版本")}
              </button>
            </div>

            {envSection === "remote" ? (
              <div className="toolbar compact">
                <select
                  className="select"
                  style={{ width: 116 }}
                  value={remoteSelector}
                  onChange={(e) => {
                    setRemoteSelector(e.target.value);
                    remoteFailedRef.current = null;
                    remoteKeyRef.current = null;
                    if (e.target.value !== "node") setLtsOnly(false);
                  }}
                >
                  {SELECTORS.map((s) => (
                    <option value={s.id} key={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
                {remoteSelector === "node" ? (
                  <label className="row" style={{ gap: 5, fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      checked={ltsOnly}
                      onChange={(e) => {
                        setLtsOnly(e.target.checked);
                        remoteKeyRef.current = null;
                      }}
                    />
                    {t("仅 LTS")}
                  </label>
                ) : null}
                <label className="row" style={{ gap: 5, fontSize: 12.5 }}>
                  <input
                    type="checkbox"
                    checked={allRemote}
                    onChange={(e) => {
                      setAllRemote(e.target.checked);
                      remoteKeyRef.current = null;
                    }}
                  />
                  {t("全部历史版本")}
                </label>
                <div className="spacer" />
                {loadingRemote ? (
                  <button className="btn ghost sm" onClick={() => void vpCancel()}>
                    <Icon name="x" size={12} />
                    {t("取消")}
                  </button>
                ) : null}
                <button
                  className="btn ghost sm"
                  onClick={() => void loadRemote(true)}
                  disabled={loadingRemote}
                >
                  <Icon name="refresh" size={12} />
                  {t("刷新")}
                </button>
              </div>
            ) : null}

            {remoteSwitching ? (
              <div className="load-strip" role="status" aria-live="polite">
                <span className="spinner dark" />
                <span>
                  {t(
                    slowRemote
                      ? "远端响应较慢，仍在获取 {tool} 版本列表…"
                      : "正在获取 {tool} 版本列表…",
                    { tool: remoteToolLabel },
                  )}
                </span>
                <span className="load-strip-note">
                  {t(allRemote ? "包含全部历史版本" : "仅稳定版本")}
                </span>
              </div>
            ) : null}

            {remoteError ? (
              <div className="inline-warn danger">
                {t("远端版本获取失败：{error}", { error: remoteError })}
                {remoteCachedAt
                  ? t(" · 正在显示 {time} 的本地缓存", { time: clock(remoteCachedAt) })
                  : ""}
              </div>
            ) : null}
            {slowRemote && !remoteSwitching ? (
              <div className="hint">{t("远端请求较慢，仍在等待 vp env list-remote…")}</div>
            ) : null}

            <div className={`list-scroll${remoteSwitching ? " is-loading" : ""}`}>
              {envSection === "installed" ? (
                !installed && !loadError ? (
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
                            items.map((i) => renderInstalledRow(s.id, i))
                          ) : (
                            <div className="list-row">
                              <span className="muted small">{t("暂无安装")}</span>
                              <div className="row-actions">
                                <button
                                  className="btn ghost sm"
                                  onClick={() => setEnvSection("remote")}
                                >
                                  {t("去安装")}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )
              ) : loadingRemote && !remote ? (
                <SkeletonRows rows={6} />
              ) : (
                <>
                  {groups.map((g) => (
                    <div className="major-group" key={g.major}>
                      <div className="major-head">
                        <span className="major-title">v{g.major}.x</span>
                        <span className="major-bar" />
                        <span className="major-count">
                          {t("{count} 个", { count: g.items.length })}
                        </span>
                      </div>
                      <div className="list">
                        {g.items.map((i) => {
                          const spec = specFor(
                            remoteSelector,
                            displayVersion(i.version),
                            remoteSelector === "node",
                          );
                          return (
                            <div className="list-row" key={`${remoteSelector}-${i.version}`}>
                              <span className="v">{displayVersion(i.version)}</span>
                              {i.lts ? <span className="tag plain">LTS {i.lts}</span> : null}
                              {i.latest ? <span className="tag accent">{t("最新")}</span> : null}
                              {i.installed ? <span className="tag ok">{t("已安装")}</span> : null}
                              <div className="row-actions">
                                {i.installed ? null : (
                                  <button
                                    className="btn sm"
                                    disabled={!!ops.busy}
                                    onClick={() => void doInstall(spec)}
                                  >
                                    {t("安装")}
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {!loadingRemote && groups.length === 0 && !remoteError ? (
                    <div className="hint">
                      {t("没有可显示的版本，试试勾选「全部历史版本」或刷新。")}
                    </div>
                  ) : null}
                </>
              )}
            </div>

            <div className="version-foot">
              <span>
                {envSection === "installed"
                  ? t("已安装 {count} 个版本", { count: installedNodeCount + installedPmCount })
                  : t("当前显示 {count} 个可安装版本", { count: remoteItems.length })}
              </span>
              <span>
                {envSection === "installed"
                  ? t("刷新于 {time}", { time: clock(lastLoadedAt) })
                  : remoteCachedAt
                    ? t("数据时间 {time}{source}", {
                        time: clock(remoteCachedAt),
                        source: remoteSource
                          ? t(" · 来源：{source}", { source: t(remoteSource.label) })
                          : "",
                      })
                    : t("来源：vp env list-remote（多源竞速）")}
              </span>
            </div>
          </section>

          <ConsolePanel
            text={ops.consoleText}
            source={ops.consoleSource}
            at={ops.consoleAt}
            onClear={ops.clearConsole}
          />
        </div>
      </div>

      {/* Vite+ 升级弹窗：全程流式展示 vp upgrade 输出，避免无反馈的长时间等待 */}
      {upgraderOpen ? (
        <div className="backdrop" role="dialog" aria-modal="true" aria-label={t("更新 Vite+")}>
          <div className="modal lg vp-upgrade-modal">
            <div className="modal-head">
              <div>
                <h3 className="modal-title">{t("更新 Vite+")}</h3>
                <p className="modal-desc">
                  {t(
                    "正在执行 vp upgrade：会重新下载 / 安装 Node、npm、pnpm 等组件，视网络情况可能持续几分钟到十几分钟，可随时取消。",
                  )}
                </p>
              </div>
            </div>
            <div className="modal-body">
              {upgradeRunning ? (
                <OperationProgress
                  label="vp upgrade"
                  startedAt={upgradeStartedAt}
                  onCancel={() => void cancelUpgrade()}
                  cancelled={upgradeCancelled}
                  stage={
                    upgradeStage
                      ? { phase: upgradeStage.phase, message: upgradeStage.message }
                      : null
                  }
                />
              ) : upgradeFinished ? (
                <div className={`vp-upgrade-result ${upgradeFinished.ok ? "ok" : "warn"}`}>
                  {upgradeFinished.ok
                    ? t("更新完成{version}。", {
                        version: upgradeFinished.newVersion
                          ? t("，当前版本 v{version}", { version: upgradeFinished.newVersion })
                          : "",
                      })
                    : upgradeFinished.cancelled
                      ? t("已取消更新。")
                      : t("更新失败，可查看下方输出定位原因。")}
                </div>
              ) : null}
              <pre
                className={
                  upgradeLines.length ? "console vp-upgrade-log" : "console empty vp-upgrade-log"
                }
                ref={upgradeLogRef}
              >
                {upgradeLines.length
                  ? upgradeLines.join("\n")
                  : upgradeRunning
                    ? t("正在连接 registry，等待 vp upgrade 输出…")
                    : t("暂无输出")}
              </pre>
            </div>
            <div className="modal-foot">
              <div className="modal-foot-side">
                <button
                  className="btn ghost sm"
                  disabled={!upgradeLines.length}
                  onClick={() =>
                    void navigator.clipboard?.writeText(upgradeLines.join("\n")).catch(() => {})
                  }
                >
                  {t("复制日志")}
                </button>
              </div>
              {upgradeRunning ? null : upgradeFinished?.ok ? (
                <button className="btn primary" onClick={() => closeUpgrader(true)}>
                  {t("重新检测并关闭")}
                </button>
              ) : (
                <button className="btn" onClick={() => closeUpgrader(false)}>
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
