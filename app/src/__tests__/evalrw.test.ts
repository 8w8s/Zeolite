import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  init: vi.fn(() => Promise.resolve()),
  rewriteGlobals: vi.fn((js: string) => "top:" + js),
  rewriteGlobalsDynamic: vi.fn((js: string, frame: boolean) => (frame ? "frame:" : "top:") + js),
  rewriteGlobalsFrame: vi.fn((js: string) => "frame:" + js),
  rewriteGlobalsSentinel: vi.fn((js: string) => "sent:" + js),
}));

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: mocks.init,
  rewriteGlobals: mocks.rewriteGlobals,
  rewriteGlobalsDynamic: mocks.rewriteGlobalsDynamic,
  rewriteGlobalsFrame: mocks.rewriteGlobalsFrame,
  rewriteGlobalsSentinel: mocks.rewriteGlobalsSentinel,
}));

describe("evalrw renamer publish (#726)", () => {
  it("publishes a non-enumerable, frame-aware, fail-closed __zlRG", async () => {
    const g = globalThis as Record<string, unknown>;
    delete g.__zlRG;
    await import("../evalrw");
    await vi.waitFor(() => expect(g.__zlRG).toBeInstanceOf(Function));

    expect(Object.getOwnPropertyDescriptor(g, "__zlRG")?.enumerable).toBe(false);
    const rg = g.__zlRG as (js: string, frame?: boolean) => string;

    expect(rg("prog")).toBe("top:prog");
    expect(rg("prog", false)).toBe("top:prog");
    expect(rg("prog", true)).toBe("frame:prog");

    mocks.rewriteGlobalsDynamic.mockImplementationOnce(() => {
      throw new Error("wasm");
    });
    expect(rg("prog")).toBe("prog");
  });
});
