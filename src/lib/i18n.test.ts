import { describe, expect, it } from "vite-plus/test";
import { translate } from "./i18n";

describe("translate", () => {
  it("keeps Chinese source text by default", () => {
    expect(translate("zh", "设置")).toBe("设置");
    expect(translate("en", "设置")).toBe("Settings");
  });

  it("interpolates values without changing unmatched text", () => {
    expect(translate("zh", "发现新版本 v{version}", { version: "0.3.0" })).toBe(
      "发现新版本 v0.3.0",
    );
    expect(translate("en", "发现新版本 v{version}", { version: "0.3.0" })).toContain("0.3.0");
    expect(translate("en", "未收录文案")).toBe("未收录文案");
  });

  it("localizes known backend warnings", () => {
    expect(
      translate(
        "en",
        "PATH 中 bun 在 Vite+ 之前命中了 C:\\Users\\test\\bun.exe；系统安装可能优先生效。",
      ),
    ).toContain("system installation may take precedence");
  });
});
