import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import { applyTheme, readThemeMode } from "./lib/theme";
import { I18nProvider } from "./lib/i18n";
import "./styles.css";

// 在 React 挂载前先落主题，避免深色模式下启动时闪一下浅色
applyTheme(readThemeMode());

const el = document.getElementById("root");
if (!el) throw new Error("#root 节点缺失");

createRoot(el).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);

// 窗口初始隐藏（tauri.conf.json 里 visible: false）：等首帧渲染完成后再显示，
// 避免打开程序时先闪现一帧空白窗口。连跑两次 rAF 确保内容已经上屏；
// 前端异常没能走到这里时，Rust 侧的 3s 兜底会强制显示窗口。
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    try {
      void getCurrentWindow()
        .show()
        .catch(() => undefined);
    } catch {
      /* 非 Tauri 环境（纯浏览器预览）忽略 */
    }
  });
});
