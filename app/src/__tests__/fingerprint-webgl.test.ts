import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { DEFAULT_PROFILE, fingerprintScript, resolveProfile, workerFingerprintScript } from "../fingerprint";

function makeFakeWebGL(nativeParams: Record<number, unknown>, nativeExts: string[]) {
  class FakeWebGLRenderingContext {
    getParameter(p: number) {
      return p in nativeParams ? nativeParams[p] : null;
    }
    getSupportedExtensions() {
      return nativeExts.slice();
    }
    getExtension(name: string) {
      return nativeExts.includes(name) ? { ext: name } : null;
    }
  }
  return FakeWebGLRenderingContext;
}

function runScript(code: string, FakeGL: unknown, worker = false) {
  class FakeNavigator {}
  class FakeScreen {}
  class FakeCanvas {}
  class FakeCtx2D { getImageData() { return { data: new Uint8ClampedArray(16) }; } }
  const sandbox: Record<string, unknown> = {
    Navigator: FakeNavigator,
    navigator: Object.create(FakeNavigator.prototype),
    Screen: FakeScreen,
    HTMLCanvasElement: FakeCanvas,
    CanvasRenderingContext2D: FakeCtx2D,
    WebGLRenderingContext: FakeGL,
    WebGL2RenderingContext: undefined,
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
  if (worker) {
    sandbox.globalThis = sandbox;
  } else {
    sandbox.globalThis = sandbox;
  }
  vm.runInNewContext(code, sandbox);
  return sandbox;
}

describe("WebGL fingerprint surface", () => {
  it("preserves default native getParameter and extension behavior when omitted", () => {
    const p = resolveProfile({
      userAgent: DEFAULT_PROFILE.userAgent,
      webglVendor: null,
      webglRenderer: null,
    });
    const FakeGL = makeFakeWebGL(
      { 3379: 16384, 37445: "Native Vendor", 37446: "Native Renderer" },
      ["EXT_blend_minmax", "WEBGL_debug_renderer_info"],
    );
    runScript(fingerprintScript(p), FakeGL);
    const gl = new FakeGL();
    expect(gl.getParameter(3379)).toBe(16384);
    expect(gl.getParameter(37445)).toBe("Native Vendor");
    expect(gl.getSupportedExtensions()).toEqual(["EXT_blend_minmax", "WEBGL_debug_renderer_info"]);
    expect(gl.getExtension("EXT_blend_minmax")).toEqual({ ext: "EXT_blend_minmax" });
  });

  it("applies caller-supplied webglParams and webglExtensions in page and worker scopes", () => {
    const p = resolveProfile({
      userAgent: DEFAULT_PROFILE.userAgent,
      webglVendor: "Google Inc. (NVIDIA)",
      webglRenderer: "ANGLE (NVIDIA, RTX 3060, D3D11)",
      webglParams: {
        3379: 32768,
        3386: [16384, 16384],
        7936: "WebKit",
        7937: "WebKit WebGL",
      },
      webglExtensions: ["OES_texture_float", "WEBGL_debug_renderer_info"],
    } as unknown);

    for (const worker of [false, true]) {
      const FakeGL = makeFakeWebGL(
        { 3379: 8192, 3386: [4096, 4096], 7936: "Orig", 34921: 16 },
        ["OES_texture_float", "EXT_disjoint_timer_query", "WEBGL_debug_renderer_info"],
      );
      runScript(worker ? workerFingerprintScript(p) : fingerprintScript(p), FakeGL, worker);
      const gl = new FakeGL();
      expect(gl.getParameter(37445)).toBe("Google Inc. (NVIDIA)");
      expect(gl.getParameter(37446)).toBe("ANGLE (NVIDIA, RTX 3060, D3D11)");
      expect(gl.getParameter(3379)).toBe(32768);
      expect(gl.getParameter(3386)).toEqual([16384, 16384]);
      expect(gl.getParameter(7936)).toBe("WebKit");
      expect(gl.getParameter(34921)).toBe(16);
      expect(gl.getSupportedExtensions()).toEqual(["OES_texture_float", "WEBGL_debug_renderer_info"]);
      expect(gl.getExtension("OES_texture_float")).toEqual({ ext: "OES_texture_float" });
      expect(gl.getExtension("EXT_disjoint_timer_query")).toBeNull();
    }
  });

  it("rejects contradictory unmasked vendor/renderer in webglParams", () => {
    expect(() =>
      resolveProfile({
        userAgent: DEFAULT_PROFILE.userAgent,
        webglVendor: "Google Inc. (NVIDIA)",
        webglRenderer: "ANGLE (NVIDIA, RTX 3060, D3D11)",
        webglParams: { 37445: "Different Vendor" },
      } as unknown),
    ).toThrow(/37445|vendor/i);
  });
});
