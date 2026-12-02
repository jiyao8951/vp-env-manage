import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { APP_BUILD, APP_VERSION } from "./lib/appMeta";
import { checkUpdate, type UpdateCheck, type UpdateState } from "./lib/update";
import TitleBar from "./components/TitleBar";
import SystemView from "./components/SystemView";
import ProjectView from "./components/ProjectView";
import SettingsView from "./components/SettingsView";
import ConfigRecovery from "./components/ConfigRecovery";
import Toasts, { type Toast, type ToastKind } from "./components/Toasts";
import Icon, { type IconName } from "./components/Icon";
import { applyTheme, readThemeMode, saveThemeMode, type ThemeMode } from "./lib/theme";
import { useI18n } from "./lib/i18n";
import {
  configBackupInfo,
  configDir,
  emptyConfig,
  errText,
  launchTarget,
  loadConfig,
  openUrl,
  restoreConfigBackup,
  saveConfig,
  setAlwaysOnTop,
  uid,
  vpEnsure,
  VP_STATUS_EVENT,
  type Config,
  type VpEnsureResult,
  type VpStatusPayload,
} from "./lib/api";

type View = "system" | "project" | "settings";

interface NavItem {
  id: View;
  label: string;
  /** 左侧导航轨上的短标签 */
  short: string;
  icon: IconName;
}

const NAV: NavItem[] = [
  { id: "system", label: "系统", short: "系统", icon: "layers" },
  { id: "project", label: "项目", short: "项目", icon: "pin" },
  { id: "settings", label: "设置", short: "设置", icon: "settings" },
];

const SUBTITLES: Record<View, string> = {
  system: "全局 Vite+ 环境管理",
  project: "所选项目的环境配置",
  settings: "设置",
};

/** 界面设计基准尺寸（逻辑像素），与 Rust 端初始窗口尺寸保持一致 */
const DESIGN_SIZE = { w: 1520, h: 940 };
/** 可用区域低于该值时布局会明显拥挤，提示用户调整分辨率 / 系统缩放 */
const MIN_VIEW = { w: 1480, h: 900 };

function ScreenSizeNotice({
  width,
  height,
  onClose,
}: {
  width: number;
  height: number;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="screen-warn"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="screen-warn-title"
    >
      <div className="screen-warn-card">
        <span className="screen-warn-icon" aria-hidden="true">
          <Icon name="alert" size={20} />
        </span>
        <h2 className="screen-warn-title" id="screen-warn-title">
          {t("屏幕可用区域不足")}
        </h2>
        <p className="screen-warn-text">
          {t("界面按 {design} 设计，当前可用区域为 {current}（逻辑像素）。", {
            design: `${DESIGN_SIZE.w} × ${DESIGN_SIZE.h}`,
            current: `${width} × ${height}`,
          })}
        </p>
        <p className="screen-warn-text">
          {t(
            "建议使用 1920 × 1080 及以上分辨率，系统缩放保持 100%；分辨率更高时（如 2560 × 1440）缩放最高可到 125%。",
          )}
        </p>
        <p className="screen-warn-note">{t("继续使用时部分内容需要滚动，布局可能不够完整。")}</p>
        <button className="btn primary" onClick={onClose} autoFocus>
          {t("仍要继续使用")}
        </button>
      </div>
    </div>
  );
}

function NavIcon({ item }: { item: NavItem }) {
  return <Icon name={item.icon} size={18} strokeWidth={1.6} />;
}

export default function App() {
  const { t } = useI18n();
  const [config, setConfig] = useState<Config | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [backupPath, setBackupPath] = useState<string | null>(null);
  const [view, setView] = useState<View>("system");
  /** 页面切换方向：沿导航顺序前进为 1，后退为 -1，用于选择横移动画方向 */
  const [viewDir, setViewDir] = useState<1 | -1>(1);
  /** 首次渲染走「入场动画」，之后的页面切换走「切换动画」 */
  const viewSwitched = useRef(false);
  const railRefs = useRef<(HTMLButtonElement | null)[]>([]);
  /** 左侧导航滑动指示条的位置（null 时不渲染） */
  const [railThumb, setRailThumb] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [vpEnsureResult, setVpEnsureResult] = useState<VpEnsureResult | null>(null);
  const [vpEnsureBusy, setVpEnsureBusy] = useState(false);
  const [vpEnsurePhase, setVpEnsurePhase] = useState<VpStatusPayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(() => readThemeMode());
  const [viewport, setViewport] = useState(() => ({
    w: window.innerWidth,
    h: window.innerHeight,
  }));
  const [sizeWarnClosed, setSizeWarnClosed] = useState(false);
  const ensureSeq = useRef(0);
  const startupChecked = useRef(false);
  const timers = useRef<number[]>([]);

  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);

  // 滑动指示条：跟随当前激活的导航项（测 DOM 实际位置，不依赖固定行高）
  useLayoutEffect(() => {
    const idx = NAV.findIndex((n) => n.id === view);
    const el = railRefs.current[idx];
    if (!el) return;
    setRailThumb(el.offsetTop + el.offsetHeight / 2 - 10);
  }, [view]);

  /** 切换页面：记录方向，供 CSS 选择前进 / 后退的横移动画 */
  const switchView = useCallback(
    (next: View) => {
      if (next === view) return;
      viewSwitched.current = true;
      const from = NAV.findIndex((n) => n.id === view);
      const to = NAV.findIndex((n) => n.id === next);
      setViewDir(to > from ? 1 : -1);
      setView(next);
    },
    [view],
  );

  // 窗口不可拉伸，只有工作区装不下设计尺寸时才会被收缩，用于提示分辨率 / 缩放不达标
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const sizeTooSmall = viewport.w < MIN_VIEW.w || viewport.h < MIN_VIEW.h;

  const notify = useCallback(
    (kind: ToastKind, title: string, text?: string) => {
      const id = uid();
      setToasts((prev) => [...prev, { id, kind, title: t(title), text: text ? t(text) : text }]);
      const timer = window.setTimeout(
        () => setToasts((prev) => prev.filter((x) => x.id !== id)),
        kind === "error" ? 8000 : 2400,
      );
      timers.current.push(timer);
    },
    [t],
  );

  // Vite+ 版本适配事件：安装 / 升级可能持续几分钟，分步反馈当前进度
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<VpStatusPayload>(VP_STATUS_EVENT, (e) => {
      if (!disposed) setVpEnsurePhase(e.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  /**
   * 检测 Vite+ 环境。默认只检测，不安装 / 升级；
   * 用户点击「自动安装 / 升级」时由调用方传 allowMutation = true。
   * 后端不缓存结果，手动「重新检测」也走同一路径，保证显示的是当前真实状态。
   */
  const runVpEnsure = useCallback(
    async (allowMutation = false) => {
      const runId = ++ensureSeq.current;
      setVpEnsureBusy(true);
      setVpEnsurePhase(null);
      try {
        const r = await vpEnsure(config?.vpPath ?? null, allowMutation);
        if (runId !== ensureSeq.current) return;
        setVpEnsureResult(r);
        if (!r.ok || !r.compliant) {
          notify("error", "Vite+ 环境自检失败", r.error ?? "请到设置页查看可执行文件信息");
        } else if (r.installed) {
          notify("success", "已安装 Vite+", t("v{version} 已就绪", { version: r.version ?? "" }));
        } else if (r.upgraded) {
          notify(
            "success",
            "已升级 Vite+",
            t("{previous} → v{version}", {
              previous: r.previous_version ? `v${r.previous_version}` : t("旧版本"),
              version: r.version ?? "",
            }),
          );
        }
      } catch (e) {
        if (runId === ensureSeq.current) {
          setVpEnsureResult(null);
          notify("error", "Vite+ 环境自检失败", errText(e));
        }
      } finally {
        if (runId === ensureSeq.current) {
          setVpEnsureBusy(false);
          setVpEnsurePhase(null);
        }
      }
    },
    [config?.vpPath, notify, t],
  );

  /** 读取配置；失败时不回退到空配置，避免后续保存把用户数据覆盖掉。 */
  const loadConfigOnce = useCallback(async () => {
    try {
      const cfg = await loadConfig();
      const normalized = { ...emptyConfig(), ...cfg };
      // 项目目录不跨会话保留：每次启动都清掉上次的项目地址，要求重新选择
      const sanitized = normalized.lastProjectDir
        ? { ...normalized, lastProjectDir: null }
        : normalized;
      setConfig(sanitized);
      savedJson.current = JSON.stringify(sanitized);
      if (sanitized !== normalized) {
        // 立刻落盘，把持久化里的旧地址也清掉；失败不影响本次会话，下次启动会再清一次
        void saveConfig(sanitized).catch(() => {});
      }
      setConfigError(null);
      setBackupPath(null);
    } catch (e) {
      setConfigError(errText(e));
      setConfig(null);
      try {
        setBackupPath(await configBackupInfo());
      } catch {
        setBackupPath(null);
      }
    }
  }, []);

  useEffect(() => {
    void loadConfigOnce();
  }, [loadConfigOnce]);

  // 主题：跟随系统时监听系统配色变化；显式浅 / 深色则直接应用
  useEffect(() => {
    applyTheme(theme);
    if (theme !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme("system");
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, [theme]);

  const changeTheme = useCallback((mode: ThemeMode) => {
    saveThemeMode(mode);
    setTheme(mode);
  }, []);

  // 启动只检测一次；不自动安装 / 升级（改动由用户在环境页确认）。
  useEffect(() => {
    if (!config || startupChecked.current) return;
    startupChecked.current = true;
    void runVpEnsure(false);
  }, [config, runVpEnsure]);

  // ---- 自身更新检测 ----------------------------------------------------
  // 只查「远端有没有更新的构建」，不下载不安装：命中后由标题栏提示跳转 Gitee 发行版页。
  // 启动后延迟请求（让首屏和 Vite+ 自检先跑完），失败静默——离线用户不该看到报错。
  const [updateCheck, setUpdateCheck] = useState<UpdateCheck | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateSeq = useRef(0);

  const runUpdateCheck = useCallback(
    async (manual: boolean) => {
      const runId = ++updateSeq.current;
      setUpdateChecking(true);
      try {
        const result = await checkUpdate();
        if (runId !== updateSeq.current) return;
        setUpdateCheck(result);
        setUpdateError(null);
        if (manual) {
          if (result.hasUpdate) {
            notify(
              "info",
              t("发现新版本 v{version}", { version: result.latest.version }),
              "点击标题栏右侧的升级提示可前往下载",
            );
          } else if (result.withdrawn) {
            notify(
              "info",
              t("v{version} 已被撤回", { version: result.latest.version }),
              "清单里还有这个版本，但发行版页已不存在，暂不提示升级",
            );
          } else {
            notify("success", "已是最新版本", `v${APP_VERSION} (build ${APP_BUILD})`);
          }
        }
      } catch (e) {
        if (runId !== updateSeq.current) return;
        const msg = errText(e);
        setUpdateError(msg);
        if (manual) notify("error", "检查更新失败", msg);
      } finally {
        if (runId === updateSeq.current) setUpdateChecking(false);
      }
    },
    [notify, t],
  );

  useEffect(() => {
    const t = window.setTimeout(() => void runUpdateCheck(false), 1500);
    timers.current.push(t);
    return () => window.clearTimeout(t);
  }, [runUpdateCheck]);

  const openUpdatePage = useCallback(() => {
    const url = updateCheck?.latest.url;
    if (!url) return;
    void openUrl(url).catch((e) => notify("error", "打开发行版页失败", errText(e)));
  }, [updateCheck, notify]);

  const updateState: UpdateState = {
    check: updateCheck,
    checking: updateChecking,
    error: updateError,
    run: () => void runUpdateCheck(true),
    open: openUpdatePage,
  };

  // ---- 配置保存：立即更新界面，400ms 防抖后原子落盘；同一时刻只允许一个写入，
  // 写入期间的新改动会在本次结束后自动接续，避免旧快照覆盖新快照。
  const pendingRef = useRef<Config | null>(null);
  const saveTimer = useRef<number | null>(null);
  const savingRef = useRef(false);
  const savedJson = useRef("");
  const flushRef = useRef<() => void>(() => {});

  const flushSave = useCallback(async () => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (savingRef.current) return;
    const next = pendingRef.current;
    if (!next) return;
    const json = JSON.stringify(next);
    if (json === savedJson.current) {
      pendingRef.current = null;
      return;
    }
    savingRef.current = true;
    try {
      await saveConfig(next);
      savedJson.current = json;
      if (pendingRef.current === next) pendingRef.current = null;
    } catch (e) {
      notify("error", "保存配置失败", errText(e));
    } finally {
      savingRef.current = false;
      if (pendingRef.current && JSON.stringify(pendingRef.current) !== savedJson.current) {
        window.setTimeout(() => flushRef.current(), 0);
      }
    }
  }, [notify]);
  flushRef.current = () => {
    void flushSave();
  };

  const persist = useCallback(
    async (next: Config) => {
      setConfig(next);
      pendingRef.current = next;
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        saveTimer.current = null;
        void flushSave();
      }, 400);
    },
    [flushSave],
  );

  // 关窗 / 切后台时尽力把最后一次改动写完（失败不打扰用户，下次启动仍可从配置读取）
  useEffect(() => {
    const onPageHide = () => {
      const pending = pendingRef.current;
      if (pending) void saveConfig(pending).catch(() => {});
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  // 关闭动画：拦下关闭请求，先把未落盘的配置写完、播一段淡出，再真正销毁窗口。
  // 标题栏关闭按钮与设置页「退出」都走 win.close()，因此统一进入这里。
  useEffect(() => {
    const win = getCurrentWindow();
    let closing = false;
    const unlisten = win.onCloseRequested((event) => {
      if (closing) return;
      closing = true;
      event.preventDefault();
      flushRef.current();
      document.documentElement.classList.add("app-closing");
      window.setTimeout(() => {
        void win.destroy().catch(() => undefined);
      }, 220);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);
  const patch = useCallback(
    (p: Partial<Config>) => {
      if (!config) return;
      void persist({ ...config, ...p });
    },
    [config, persist],
  );

  /** 切换窗口置顶：同时作用于窗口本身与配置 */
  const toggleAlwaysOnTop = useCallback(() => {
    if (!config) return;
    const next = !config.alwaysOnTop;
    void setAlwaysOnTop(next).catch((e) => notify("error", "切换置顶失败", errText(e)));
    void persist({ ...config, alwaysOnTop: next });
  }, [config, persist, notify]);

  const restoreBackup = useCallback(async () => {
    try {
      const cfg = await restoreConfigBackup();
      const normalized = { ...emptyConfig(), ...cfg };
      setConfig(normalized);
      savedJson.current = JSON.stringify(normalized);
      setConfigError(null);
      setBackupPath(null);
      notify("success", "已从备份恢复配置", "原损坏文件未被写入，备份保持原样");
    } catch (e) {
      notify("error", "恢复配置失败", errText(e));
    }
  }, [notify]);

  const openConfigFolder = useCallback(async () => {
    try {
      const dir = await configDir();
      await launchTarget(dir);
    } catch (e) {
      notify("error", "打开配置目录失败", errText(e));
    }
  }, [notify]);

  /* ------------------------------------------------------------------ UI */

  if (configError) {
    return (
      <ConfigRecovery
        error={configError}
        backupPath={backupPath}
        onReload={() => void loadConfigOnce()}
        onRestore={() => void restoreBackup()}
        onOpenFolder={() => void openConfigFolder()}
      />
    );
  }

  if (!config) {
    return (
      <div className="shell">
        <TitleBar />
        <div className="center-loading">
          <span className="spinner dark" />
          {t("正在加载配置…")}
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <TitleBar
        subtitle={t(SUBTITLES[view])}
        alwaysOnTop={config.alwaysOnTop}
        onToggleAlwaysOnTop={toggleAlwaysOnTop}
        update={updateCheck?.hasUpdate ? updateCheck.latest : null}
        onOpenUpdate={openUpdatePage}
      />
      <div className="workspace">
        <nav className="rail" aria-label={t("主导航")}>
          {railThumb !== null ? (
            <span className="rail-thumb" style={{ top: railThumb }} aria-hidden="true" />
          ) : null}
          {NAV.map((item, i) => (
            <button
              key={item.id}
              ref={(el) => {
                railRefs.current[i] = el;
              }}
              className={`rail-item ${view === item.id ? "active" : ""}`}
              onClick={() => switchView(item.id)}
              title={t(item.label)}
              aria-current={view === item.id ? "page" : undefined}
            >
              <span className="rail-icon">
                <NavIcon item={item} />
              </span>
              <span className="rail-label">{t(item.short)}</span>
            </button>
          ))}
          <div className="rail-foot">v{APP_VERSION}</div>
        </nav>

        <main
          className={`content content-env ${viewDir === 1 ? "dir-forward" : "dir-back"}`}
          key={view}
          data-switch={viewSwitched.current ? "true" : "false"}
        >
          {view === "settings" ? (
            <SettingsView
              config={config}
              notify={notify}
              onToggleAlwaysOnTop={toggleAlwaysOnTop}
              onConfigChange={(next) => void persist(next)}
              vpPath={config.vpPath ?? null}
              ensure={vpEnsureResult}
              ensureBusy={vpEnsureBusy}
              onRecheck={() => void runVpEnsure(false)}
              theme={theme}
              onThemeChange={changeTheme}
              update={updateState}
            />
          ) : view === "system" ? (
            <SystemView
              vpPath={config.vpPath ?? null}
              notify={notify}
              ensure={vpEnsureResult}
              ensureBusy={vpEnsureBusy}
              ensurePhase={vpEnsurePhase}
              onRecheck={() => void runVpEnsure(false)}
              onRepair={() => void runVpEnsure(true)}
            />
          ) : (
            <ProjectView
              vpPath={config.vpPath ?? null}
              projectDir={config.lastProjectDir ?? null}
              onProjectDirChange={(dir) => patch({ lastProjectDir: dir })}
              notify={notify}
              ensure={vpEnsureResult}
              ensureBusy={vpEnsureBusy}
            />
          )}
        </main>
      </div>
      <Toasts toasts={toasts} onClose={(id) => setToasts((p) => p.filter((t) => t.id !== id))} />
      {sizeTooSmall && !sizeWarnClosed ? (
        <ScreenSizeNotice
          width={viewport.w}
          height={viewport.h}
          onClose={() => setSizeWarnClosed(true)}
        />
      ) : null}
    </div>
  );
}
