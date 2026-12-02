import { invoke } from "@tauri-apps/api/core";
import { APP_BUILD, APP_VERSION } from "./appMeta";
import { parseSemver } from "./version";
import { readLanguage, translate } from "./i18n";

/** 远端最新版本清单，对应仓库根目录的 version.json */
export interface UpdateManifest {
  /** 语义化版本，如 "0.2.0" */
  version: string;
  /** 内部版本号：semver 相同时用它判断是不是更新的构建 */
  build: number;
  /** 更新说明（纯文本） */
  notes: string;
  /** Gitee 发行版页地址 */
  url: string;
  /** 发布日期 YYYY-MM-DD */
  releasedAt: string;
}

/** 本机版本（由 Rust 端从 tauri.conf.json + 编译期 build 注入返回） */
export interface AppVersion {
  version: string;
  build: number;
}

/** 一次检查的结果 */
export interface UpdateCheck {
  latest: UpdateManifest;
  /** 远端是否比本机新（且发行版页确实存在） */
  hasUpdate: boolean;
  /**
   * 清单声称有新版本，但发行版页已不存在（404）——通常是版本被撤回、
   * 清单却没跟着改。此时不提示升级，只如实说明。
   */
  withdrawn: boolean;
  checkedAt: number;
}

/** 界面用的更新状态（标题栏与设置页共享同一份） */
export interface UpdateState {
  /** 最近一次成功检查的结果；未检查或检查失败时为 null */
  check: UpdateCheck | null;
  /** 是否正在请求远端 */
  checking: boolean;
  /** 检查失败的原因（静默降级用，不弹提示） */
  error: string | null;
  /** 手动检查（会把结果回报给用户） */
  run: () => void;
  /** 打开 Gitee 发行版页 */
  open: () => void;
}

export const fetchUpdateManifest = () => invoke<UpdateManifest>("app_update_manifest");

/**
 * 发行版页是否还在。返回 false = 已撤回/不存在；抛错 = 探测失败（网络问题）。
 * 由 Rust 侧发起请求（避开 CORS），并限制只能探测本仓库的 releases 地址。
 */
export const probeUpdatePage = (url: string) => invoke<boolean>("app_update_probe", { url });

export const fetchAppVersion = () => invoke<AppVersion>("app_version");

/**
 * 远端是否比本机新：先逐段比 semver，三段都相同时再比内部 build。
 * 只比「新」，不处理远端回退的情况——回退不应该提示用户升级。
 */
export function isNewer(
  latest: UpdateManifest,
  currentVersion = APP_VERSION,
  currentBuild = APP_BUILD,
): boolean {
  const remote = parseSemver(latest.version);
  const local = parseSemver(currentVersion);
  for (let i = 0; i < 3; i++) {
    if (remote[i] !== local[i]) return remote[i] > local[i];
  }
  return Number(latest.build ?? 0) > currentBuild;
}

/** 拉清单、算是否更新，并确认发行版页真的存在 */
export async function checkUpdate(): Promise<UpdateCheck> {
  const latest = await fetchUpdateManifest();
  const checkedAt = Date.now();

  // 版本不比本机新就不必多打一次请求
  if (!isNewer(latest)) return { latest, hasUpdate: false, withdrawn: false, checkedAt };

  // 清单说更新，再确认下载页还在：删了发行版却没改清单时，不要把用户引到 404。
  // 探测失败（断网、限流）按「未知」处理，仍然提示——漏报一个真实更新比多一个失效链接更糟。
  let reachable = true;
  try {
    reachable = await probeUpdatePage(latest.url);
  } catch {
    reachable = true;
  }
  return { latest, hasUpdate: reachable, withdrawn: !reachable, checkedAt };
}

/**
 * 界面展示用的短错误：后端错误里带着完整 URL（排查有用，展示太吵），
 * 这里把链接折叠成「更新清单」并截断，完整文本仍可在 tooltip 里看到。
 */
export function briefError(message: string, max = 46): string {
  const cleaned = message
    .replace(/https?:\/\/\S+/g, translate(readLanguage(), "更新清单"))
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}
