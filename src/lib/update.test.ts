import { describe, expect, it } from "vite-plus/test";
import { isNewer, type UpdateManifest } from "./update";

const manifest = (version: string, build: number): UpdateManifest => ({
  version,
  build,
  notes: "",
  url: "",
  releasedAt: "",
});

describe("isNewer", () => {
  it("compares semver before build", () => {
    expect(isNewer(manifest("0.3.0", 0), "0.2.9", 99)).toBe(true);
    expect(isNewer(manifest("0.2.0", 99), "0.2.1", 1)).toBe(false);
    expect(isNewer(manifest("1.0.0", 1), "0.9.9", 500)).toBe(true);
  });

  it("falls back to build when semver is equal", () => {
    expect(isNewer(manifest("0.2.0", 3), "0.2.0", 2)).toBe(true);
    expect(isNewer(manifest("0.2.0", 2), "0.2.0", 2)).toBe(false);
    expect(isNewer(manifest("0.2.0", 1), "0.2.0", 2)).toBe(false);
  });

  it("accepts a v-prefixed remote version", () => {
    expect(isNewer(manifest("v0.2.1", 1), "0.2.0", 5)).toBe(true);
  });
});
