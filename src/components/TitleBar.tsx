import { useRef } from "react";
import { getCurrentWindow, LogicalPosition } from "@tauri-apps/api/window";
import LogoMark from "./Logo";
import type { UpdateManifest } from "../lib/update";
import { useI18n } from "../lib/i18n";

const win = getCurrentWindow();

function Icon({ d, size = 12 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" aria-hidden="true">
      <path d={d} stroke="currentColor" strokeWidth={1} fill="none" strokeLinecap="round" />
    </svg>
  );
}

interface Props {
  subtitle?: string;
  /** 窗口是否置顶 */
  alwaysOnTop?: boolean;
  onToggleAlwaysOnTop?: () => void;
  /** 远端检测到的新版本；null 表示已是最新或尚未检查 */
  update?: UpdateManifest | null;
  /** 点击升级提示（打开发行版页） */
  onOpenUpdate?: () => void;
}

export default function TitleBar({
  subtitle,
  alwaysOnTop,
  onToggleAlwaysOnTop,
  update,
  onOpenUpdate,
}: Props) {
  const { language, setLanguage, t } = useI18n();
  /* 自定义拖拽：不用 data-tauri-drag-region，避免拖到屏幕边缘时触发
     Windows Aero Snap 贴边分屏/最大化（窗口固定尺寸，分屏没有意义） */
  const drag = useRef<{ dx: number; dy: number; ready: boolean; raf: number } | null>(null);

  const onDragStart = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || drag.current) return;
    // React 合成事件派发完后 currentTarget 会被置空，必须先同步取出；
    // drag.current 也必须同步置位，否则快速点击时 pointerup 可能先于
    // 异步准备完成，导致本次拖拽丢失
    const el = e.currentTarget;
    const pid = e.pointerId;
    const sx = e.screenX;
    const sy = e.screenY;
    drag.current = { dx: 0, dy: 0, ready: false, raf: 0 };
    void (async () => {
      try {
        const sf = await win.scaleFactor();
        const pos = await win.outerPosition();
        if (drag.current) {
          drag.current.dx = sx - pos.x / sf;
          drag.current.dy = sy - pos.y / sf;
          drag.current.ready = true;
          el.setPointerCapture(pid);
        }
      } catch {
        /* 忽略 */
      }
    })();
  };

  const onDragMove = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || !d.ready || d.raf) return;
    const x = e.screenX - d.dx;
    const y = e.screenY - d.dy;
    d.raf = requestAnimationFrame(() => {
      d.raf = 0;
      void win.setPosition(new LogicalPosition(x, y)).catch(() => undefined);
    });
  };

  const onDragEnd = (e: React.PointerEvent<HTMLElement>) => {
    if (!drag.current) return;
    if (drag.current.raf) cancelAnimationFrame(drag.current.raf);
    drag.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* 忽略 */
    }
  };

  return (
    <div className="titlebar">
      <div
        className="tb-left"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
      >
        <div className="tb-logo">
          <LogoMark size={22} />
        </div>
        <span className="tb-title">EnvManager</span>
        {subtitle ? (
          <>
            <span className="tb-sep" aria-hidden="true" />
            {/* key 随副标题变化，切换页面时重播一次淡入 */}
            <span className="tb-sub" key={subtitle}>
              {subtitle}
            </span>
          </>
        ) : null}
      </div>

      <div className="tb-actions">
        {update ? (
          <button
            className="tb-update"
            title={[
              t("新版本 v{version}{build} 可用", {
                version: update.version,
                build: update.build ? ` (build ${update.build})` : "",
              }),
              update.notes,
            ]
              .filter(Boolean)
              .join("\n\n")}
            onClick={onOpenUpdate}
          >
            <Icon d="M5 1.6 V7.2 M3 5.2 L5 7.2 L7 5.2 M2 8.9 H8" size={11} />
            <span>{t("v{version} 可升级", { version: update.version })}</span>
          </button>
        ) : null}
        <button
          className="tb-btn tb-language"
          title={language === "zh" ? "Switch to English" : "切换为中文"}
          aria-label={language === "zh" ? "Switch to English" : "切换为中文"}
          onClick={() => setLanguage(language === "zh" ? "en" : "zh")}
        >
          {language === "zh" ? "EN" : "中"}
        </button>
        {onToggleAlwaysOnTop ? (
          <button
            className={`tb-btn ${alwaysOnTop ? "on" : ""}`}
            title={alwaysOnTop ? t("取消置顶") : t("窗口置顶")}
            aria-label={alwaysOnTop ? t("取消置顶") : t("窗口置顶")}
            aria-pressed={!!alwaysOnTop}
            onClick={onToggleAlwaysOnTop}
          >
            <Icon d="M2.1 2.1 H7.9 M5 2.1 V8.3 M3.3 4.1 L5 2.1 L6.7 4.1" size={12} />
          </button>
        ) : null}
        <button
          className="tb-btn"
          title={t("最小化")}
          onClick={() => void win.minimize()}
          aria-label={t("最小化")}
        >
          <Icon d="M0.8 5 H9.2" size={12} />
        </button>
        <button
          className="tb-btn close"
          title={t("退出 EnvManager")}
          onClick={() => void win.close()}
          aria-label={t("退出 EnvManager")}
        >
          <Icon d="M0.9 0.9 L9.1 9.1 M9.1 0.9 L0.9 9.1" size={12} />
        </button>
      </div>
    </div>
  );
}
