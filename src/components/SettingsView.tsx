import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  configDir,
  envPathAudit,
  errText,
  launchTarget,
  type Config,
  type PathAudit,
  type VpEnsureResult,
} from "../lib/api";
import { APP_BUILD, APP_NAME, APP_VERSION } from "../lib/appMeta";
import type { Notify } from "../lib/envShared";
import type { ThemeMode } from "../lib/theme";
import { briefError, type UpdateState } from "../lib/update";
import { useI18n } from "../lib/i18n";
import Icon from "./Icon";
import LogoMark from "./Logo";

const THEMES: { id: ThemeMode; label: string; desc: string }[] = [
  { id: "system", label: "跟随系统", desc: "随 Windows 浅色 / 深色设置自动切换" },
  { id: "light", label: "浅色", desc: "默认的高对比浅色界面" },
  { id: "dark", label: "深色", desc: "低亮度环境下更舒适的深色界面" },
];

/** 预置数据源开关（官方源始终参与，不在此列）。新增源默认关闭，按需手动开启。 */
const SOURCE_OPTIONS: {
  id: keyof Config["remoteSources"];
  title: string;
  desc: string;
}[] = [
  {
    id: "npmmirror",
    title: "npmmirror 镜像（阿里）",
    desc: "Node 二进制 + npm registry，与官方实时同步，推荐启用。",
  },
  {
    id: "tuna",
    title: "清华 TUNA 镜像",
    desc: "仅 Node 二进制镜像，与官方同步；不参与包管理器查询。",
  },
  {
    id: "bfsu",
    title: "北外 BFSU 镜像",
    desc: "仅 Node 二进制镜像，TUNA 同源站点，实测与官方同步。",
  },
  {
    id: "tencent",
    title: "腾讯云镜像",
    desc: "Node 二进制 + npm registry；Node 同步偶有数天滞后，registry 实时，由官方复核兜底。",
  },
  {
    id: "huawei",
    title: "华为云镜像",
    desc: "Node 二进制 + npm registry；Node 同步偶有数天滞后，registry 实时，由官方复核兜底。",
  },
];

interface Props {
  config: Config;
  notify: Notify;
  /** 切换窗口置顶（同时写配置） */
  onToggleAlwaysOnTop: () => void;
  /** 保存配置变更（防抖落盘） */
  onConfigChange: (next: Config) => void;
  vpPath: string | null;
  /** 启动自检结果：自动探测到的可执行文件与版本，只读展示 */
  ensure: VpEnsureResult | null;
  ensureBusy: boolean;
  onRecheck: () => void;
  theme: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  /** 自身更新检测状态（与标题栏共享同一份） */
  update: UpdateState;
}

/** 从完整可执行文件路径取所在目录（同时兼容 / 与 \ 分隔符） */
function dirnameOf(path: string | null | undefined): string | null {
  if (!path) return null;
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return cut > 0 ? path.slice(0, cut) : path;
}

export default function SettingsView({
  config,
  notify,
  onToggleAlwaysOnTop,
  onConfigChange,
  vpPath,
  ensure,
  ensureBusy,
  onRecheck,
  theme,
  onThemeChange,
  update,
}: Props) {
  const { t } = useI18n();
  const [dir, setDir] = useState<string>("");
  const [audit, setAudit] = useState<PathAudit | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const sources = config.remoteSources;

  const patchSources = (patch: Partial<Config["remoteSources"]>) =>
    onConfigChange({ ...config, remoteSources: { ...sources, ...patch } });

  /** 配置目录直接展示，不需要先点一次按钮 */
  useEffect(() => {
    void configDir()
      .then(setDir)
      .catch((e) => notify("error", "读取配置目录失败", errText(e)));
  }, [notify]);

  /** 只读审计：每次自检结果变化后重新读取 PATH 中的 vp 副本，不缓存 */
  useEffect(() => {
    let alive = true;
    void envPathAudit(vpPath)
      .then((a) => {
        if (alive) {
          setAudit(a);
          setAuditError(null);
        }
      })
      .catch((e) => {
        if (alive) setAuditError(errText(e));
      });
    return () => {
      alive = false;
    };
  }, [vpPath, ensure]);

  const vpDir = dirnameOf(ensure?.path);
  const copies = audit?.vp_candidates ?? [];
  const multiple = copies.length > 1;
  const verified = !!ensure?.ok && !!ensure?.compliant;

  return (
    <div className="env-view settings-view flow-view">
      <div className="page-head">
        <div className="page-title-row">
          <span className="page-icon">
            <Icon name="settings" size={18} />
          </span>
          <div>
            <h2 className="page-title">{t("设置")}</h2>
            <p className="page-desc">{t("配置存储于本机应用数据目录，不会随安装包带走。")}</p>
          </div>
        </div>
      </div>

      <div className="settings-grid">
        <div className="card settings-card">
          <div className="section-head">
            <span className="section-icon">
              <Icon name="sparkles" size={14} />
            </span>
            <h4 className="section-title">{t("外观")}</h4>
            <span className="section-count">{t("仅影响界面")}</span>
          </div>

          <div className="theme-options" role="radiogroup" aria-label={t("配色主题")}>
            {THEMES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={theme === item.id}
                className={`theme-option ${theme === item.id ? "active" : ""}`}
                onClick={() => onThemeChange(item.id)}
              >
                <span className="theme-swatch" data-mode={item.id} aria-hidden="true" />
                <span className="theme-option-body">
                  <span className="theme-option-title">{t(item.label)}</span>
                  <span className="theme-option-desc">{t(item.desc)}</span>
                </span>
                {theme === item.id ? <Icon name="check" size={14} /> : null}
              </button>
            ))}
          </div>
          <div className="hint">
            {t("浅色 / 深色共用同一套语义化 token，主题只保存在本机浏览器存储。")}
          </div>
        </div>

        <div className="card settings-card">
          <div className="section-head">
            <span className="section-icon">
              <Icon name="monitor" size={14} />
            </span>
            <h4 className="section-title">{t("启动与窗口")}</h4>
            <span className="section-count">{t("窗口行为")}</span>
          </div>

          <label className="switch-row">
            <input
              type="checkbox"
              checked={config.alwaysOnTop}
              onChange={() => onToggleAlwaysOnTop()}
            />
            <span className="switch-text">
              <span className="switch-title">{t("窗口始终置顶")}</span>
              <span className="switch-desc">
                {t("常驻小面板时打开；也可用标题栏的置顶按钮切换。")}
              </span>
            </span>
          </label>

          <div className="row settings-actions">
            {/* 走 win.close() 而不是后端直接 exit：与标题栏关闭按钮统一，
                都经过前端的关闭动画（淡出后再销毁窗口） */}
            <button
              className="btn danger"
              onClick={() =>
                void getCurrentWindow()
                  .close()
                  .catch(() => undefined)
              }
            >
              {t("退出 {app}", { app: APP_NAME })}
            </button>
          </div>
          <div className="hint">
            {t("关闭窗口即退出程序；重复启动只会唤出已有窗口，不会多开一份。")}
          </div>
        </div>

        <div className="card settings-card">
          <div className="section-head">
            <span className="section-icon">
              <Icon name="bolt" size={14} />
            </span>
            <h4 className="section-title">{t("Vite+ 可执行文件")}</h4>
            <span className="section-count">{t("自动检测")}</span>
          </div>

          <div className="detail-list">
            <div className="detail-row">
              <span>{t("所在目录")}</span>
              <code className="path-text ellipsis" title={vpDir ?? undefined}>
                {vpDir ?? (ensureBusy ? t("检测中…") : t("未找到"))}
              </code>
            </div>
            <div className="detail-row">
              <span>{t("可执行文件")}</span>
              <code className="path-text ellipsis" title={ensure?.path ?? undefined}>
                {ensure?.path ?? "—"}
              </code>
            </div>
            <div className="detail-row">
              <span>{t("版本 / 状态")}</span>
              <span>
                {ensure?.version ? `v${ensure.version}` : "—"}
                <span className={`tag ${verified ? "ok" : "warn"}`} style={{ marginLeft: 8 }}>
                  {verified ? t("已识别") : ensureBusy ? t("检测中") : t("未通过自检")}
                </span>
              </span>
            </div>
            <div className="detail-row">
              <span>{t("PATH 中的副本")}</span>
              <span>
                {copies.length
                  ? t("{count} 个", { count: copies.length })
                  : audit
                    ? t("1 个")
                    : t("检测中…")}
              </span>
            </div>
          </div>

          {multiple ? (
            <div className="inline-warn danger" style={{ marginTop: 10 }}>
              {t("检测到多个 vp 副本，不同终端可能解析到不同版本：")}
              {copies.map((c) => (
                <div key={c.path} className="muted small">
                  · {c.path}
                  {c.version ? ` (v${c.version})` : ""}
                  {c.primary ? t(" · 当前使用") : ""}
                </div>
              ))}
            </div>
          ) : null}

          {audit?.warnings.length ? (
            <div className="inline-warn" style={{ marginTop: 10 }}>
              {audit.warnings.map((warning) => t(warning)).join(t("；"))}
            </div>
          ) : null}
          {auditError ? (
            <div className="inline-warn danger" style={{ marginTop: 10 }}>
              {t("副本审计失败：{error}", { error: auditError })}
            </div>
          ) : null}

          <div className="row settings-actions">
            <button className="btn" onClick={onRecheck} disabled={ensureBusy}>
              <Icon name="refresh" size={14} />
              {ensureBusy ? t("检测中…") : t("重新检测")}
            </button>
          </div>
          <div className="hint">
            {t(
              "可执行文件由应用自动探测并校验身份，无需手动指定。检测到新版本时可在「系统」页一键升级，也可在命令行执行 vp upgrade。",
            )}
          </div>
        </div>

        <div className="card settings-card">
          <div className="section-head">
            <span className="section-icon">
              <Icon name="download" size={14} />
            </span>
            <h4 className="section-title">{t("版本数据源")}</h4>
            <span className="section-count">{t("多源竞速")}</span>
          </div>

          <div className="hint" style={{ marginTop: 0 }}>
            {t(
              "可安装版本列表会并行请求多个数据源，谁先返回完整数据就先显示谁。官方源始终参与并作为新鲜度基准：镜像数据比官方旧时会自动替换为官方数据。安装版本时也会跟随列表的数据源下载。",
            )}
          </div>

          {SOURCE_OPTIONS.map((opt) => (
            <label className="switch-row" key={opt.id}>
              <input
                type="checkbox"
                checked={sources[opt.id]}
                onChange={(e) => patchSources({ [opt.id]: e.target.checked })}
              />
              <span className="switch-text">
                <span className="switch-title">{t(opt.title)}</span>
                <span className="switch-desc">{t(opt.desc)}</span>
              </span>
            </label>
          ))}
          <div className="hint">
            {t(
              "北外 / 腾讯云 / 华为云默认关闭，作为备用源；常用源拉取失败或缓慢时可手动开启加入竞速。",
            )}
          </div>
        </div>

        <div className="card settings-card">
          <div className="section-head">
            <span className="section-icon">
              <Icon name="folder" size={14} />
            </span>
            <h4 className="section-title">{t("数据")}</h4>
          </div>
          <div className="row">
            <code className="input mono readonly" title={dir}>
              {dir || t("读取中…")}
            </code>
            <button
              className="btn"
              disabled={!dir}
              onClick={() =>
                void launchTarget(dir).catch((e) => notify("error", "打开失败", errText(e)))
              }
            >
              <Icon name="external" size={14} />
              {t("打开")}
            </button>
          </div>
          <div className="detail-list">
            <div className="detail-row">
              <span>{t("配置文件")}</span>
              <code className="path-text">config.json</code>
            </div>
            <div className="detail-row">
              <span>{t("自动备份")}</span>
              <code className="path-text">config.json.bak</code>
            </div>
          </div>
          <div className="hint">{t("应用配置、自动备份都存放在这个目录。")}</div>
        </div>

        <div className="card settings-card settings-about">
          <div className="section-head">
            <span className="section-icon">
              <Icon name="info" size={14} />
            </span>
            <h4 className="section-title">{t("关于")}</h4>
          </div>
          <div className="about-brand">
            <LogoMark size={38} />
            <div className="about-text">
              <div className="about-name">
                {APP_NAME}
                <span className="about-version">v{APP_VERSION}</span>
                <span className="about-build">build {APP_BUILD}</span>
              </div>
              <div className="about-meta">Tauri 2 · React 19 · TypeScript 7 (tsgo)</div>
            </div>
          </div>

          <div className="about-update">
            <div className="about-update-text">
              <span className={`about-update-title ${update.check?.hasUpdate ? "new" : ""}`}>
                {update.check?.hasUpdate
                  ? t("新版本 v{version} 可用", { version: update.check.latest.version })
                  : update.check?.withdrawn
                    ? t("v{version} 已被撤回", { version: update.check.latest.version })
                    : update.check
                      ? t("已是最新版本")
                      : update.error
                        ? t("检查更新失败")
                        : t("尚未检查更新")}
              </span>
              <span className="about-update-desc" title={update.error ?? undefined}>
                {update.check?.hasUpdate
                  ? [
                      update.check.latest.build
                        ? t("build {build}", { build: update.check.latest.build })
                        : "",
                      update.check.latest.releasedAt
                        ? t("发布于 {date}", { date: update.check.latest.releasedAt })
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ") || t("前往 Gitee 下载新版本")
                  : update.check?.withdrawn
                    ? t("清单里仍写着该版本，但发行版页已不存在，暂不提示升级")
                    : update.error
                      ? t(briefError(update.error))
                      : t("启动时会自动检查；绿色版需手动下载替换 exe")}
              </span>
            </div>
            {update.check?.hasUpdate ? (
              <button className="btn primary sm" onClick={update.open}>
                <Icon name="download" size={13} />
                {t("去下载")}
              </button>
            ) : (
              <button className="btn sm" onClick={update.run} disabled={update.checking}>
                {update.checking ? (
                  <span className="spinner dark" />
                ) : (
                  <Icon name="refresh" size={13} />
                )}
                {update.checking ? t("检查中") : t("检查更新")}
              </button>
            )}
          </div>
          <div className="hint">
            {t(
              "基于 Vite+ 1.7.0 及以上的 vp env 命令；「系统」管理全局环境，「项目」只作用于所选目录。",
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
