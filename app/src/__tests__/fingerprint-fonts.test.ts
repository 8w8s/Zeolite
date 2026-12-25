import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { DEFAULT_PROFILE, fingerprintScript, resolveProfile } from "../fingerprint";

function runFontScript(code: string, installed: Set<string>) {
  class FakeNavigator {}
  class FakeScreen {}
  class FakeCanvas {}
  class FakeCtx2D { getImageData() { return { data: new Uint8ClampedArray(16) }; } }
  const fonts = {
    check(font: string) {
      const m = /(?:^|\s)\d+(?:\.\d+)?(?:px|pt|em|rem|%)\s+(.+)$/i.exec(font.trim());
      const fam = (m ? m[1] : font).split(",")[0]!.trim().replace(/^["']|["']$/g, "").toLowerCase();
      return installed.has(fam);
    },
  };
  const sandbox: Record<string, unknown> = {
    Navigator: FakeNavigator,
    navigator: Object.create(FakeNavigator.prototype),
    Screen: FakeScreen,
    HTMLCanvasElement: FakeCanvas,
    CanvasRenderingContext2D: FakeCtx2D,
    document: { fonts },
    Date,
    Intl,
    Object,
    Array,
    Set,
    WeakMap,
    Proxy,
    Reflect,
    String,
    Number,
    Math,
    isNaN,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return fonts;
}

describe("Font surface allowlist shim", () => {
  it("leaves document.fonts.check native when fonts is omitted", () => {
    const p = resolveProfile({ userAgent: DEFAULT_PROFILE.userAgent });
    const fonts = runFontScript(fingerprintScript(p), new Set(["arial", "menlo"]));
    expect(fonts.check('12px "Menlo"')).toBe(true);
    expect(fonts.check("12px Arial")).toBe(true);
  });

  it("filters non-allowlisted fonts while preserving native checks for allowlisted fonts", () => {
    const p = resolveProfile({
      userAgent: DEFAULT_PROFILE.userAgent,
      fonts: ["Arial", "Calibri"],
    } as unknown);
    const fonts = runFontScript(fingerprintScript(p), new Set(["arial", "menlo"]));
    expect(fonts.check("12px Arial")).toBe(true);
    expect(fonts.check("12px Calibri")).toBe(false);
    expect(fonts.check('12px "Menlo"')).toBe(false);
  });
});
