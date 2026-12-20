import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ inputs: [] as unknown[] }));
const record = (input: unknown): void => { state.inputs.push(input); };
vi.mock("../rewriter_wasm/rewriter_wasm.js", () => ({
  default: async (input: unknown) => { record(input); },
}));
vi.mock("../seam_wasm/seam_wasm.js", () => ({
  default: async (input: unknown) => { record(input); },
}));
vi.mock("../adblock_wasm/adblock_wasm.js", () => ({
  default: async (input: unknown) => { record(input); },
}));
vi.mock("../cookies_wasm/cookies_wasm.js", () => ({
  default: async (input: unknown) => { record(input); },
}));

import { initTransform, rewriter } from "../transform";
import { initSeamWasm } from "../seam";
import { initAdblockWasm } from "../adblockwasm";
import { initCookiesWasmGlue } from "../cookieswasm";
import { fetchWithPrecache, precacheCacheName } from "../engine-precache";
import { ZEOLITE_VERSION } from "../version";

const ORIGIN = "https://w.example.org";
const SCRIPT = ORIGIN + "/zlsw/sw.js";
const VENDOR = "d".repeat(64);
const CACHE = precacheCacheName(SCRIPT, ZEOLITE_VERSION, VENDOR);
const ASSETS = [
  ["rewriter_wasm_bg.wasm", "cached:rewriter"],
  ["seam_wasm_bg.wasm", "cached:seam"],
  ["adblock_wasm_bg.wasm", "cached:adblock"],
  ["cookies_wasm_bg.wasm", "cached:cookies"],
] as const;
const keyOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? new URL(input, SCRIPT).href : input instanceof URL ? input.href : input.url;

describe("worker-internal WASM precache", () => {
  beforeEach(() => {
    state.inputs = [];
    const store = new Map<string, Response>();
    for (const [path, body] of ASSETS) {
      store.set(ORIGIN + "/zlsw/" + path, new Response(body, {
        headers: { "content-type": "application/wasm" },
      }));
    }
    const storage = {
      open: async (name: string) => {
        expect(name).toBe(CACHE);
        return {
          match: async (input: RequestInfo | URL) => store.get(keyOf(input))?.clone() ?? null,
          put: async (input: RequestInfo | URL, response: Response) => {
            store.set(keyOf(input), response.clone());
          },
        };
      },
      keys: async () => [CACHE],
      delete: async () => false,
    } as unknown as CacheStorage;
    const doFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (keyOf(input).endsWith("/precache-vendor-sha")) {
        return new Response(VENDOR, { status: 200, headers: { "content-type": "text/plain" } });
      }
      return new Response("network:wasm", {
        status: 200,
        headers: { "content-type": "application/wasm" },
      });
    });
    vi.stubGlobal("caches", storage);
    vi.stubGlobal("fetch", doFetch);
    vi.stubGlobal("self", { location: { origin: ORIGIN, href: SCRIPT } });
    initTransform({
      routeReady: () => Promise.resolve(),
      routeKey: () => null,
      fpScript: () => null,
      siteScript: async () => null,
      setDegraded: () => {},
      lazyImages: () => false,
      fetchAsset: fetchWithPrecache,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes cached Responses to every worker WASM initializer without asset fetches", async () => {
    await rewriter();
    await initSeamWasm();
    await initAdblockWasm();
    await initCookiesWasmGlue();
    expect(state.inputs).toHaveLength(ASSETS.length);
    for (let i = 0; i < ASSETS.length; i++) {
      expect(state.inputs[i]).toBeInstanceOf(Response);
      expect(await (state.inputs[i] as Response).text()).toBe(ASSETS[i][1]);
    }
    expect(vi.mocked(fetch).mock.calls.filter((call) =>
      !keyOf(call[0] as RequestInfo | URL).endsWith("/precache-vendor-sha"),
    )).toHaveLength(0);
  });
});
