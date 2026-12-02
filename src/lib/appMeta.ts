import pkg from "../../package.json" with { type: "json" };

/** 应用名与版本号唯一出处（package.json），避免界面各处硬编码漂移 */
export const APP_NAME = "EnvManager";

/** 对外语义化版本，发版时随 package.json 一起升 */
export const APP_VERSION: string = pkg.version;

/**
 * 内部版本号：每次发版 +1 的单调递增整数。
 * 同一 semver 下（例如只改打包参数、修了文案）也能区分出「有更新的构建」，
 * 由 scripts/release.ts 统一维护，编译期注入 Rust 端。
 */
export const APP_BUILD: number = Number((pkg as { build?: number }).build ?? 0);

/** 形如 `v0.2.0 (build 3)` */
export const APP_VERSION_LABEL = `v${APP_VERSION} (build ${APP_BUILD})`;
