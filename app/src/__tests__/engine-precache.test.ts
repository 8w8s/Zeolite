import { describe, expect, it, vi } from "vitest";
import {
  PRECACHE_RETRY_MS,
  createEnginePrecache,
  precacheCacheName,
  precacheEntries,
  servedVendorVersion,
} from "../engine-precache";

const SCRIPT = "https://engine.test/zlsw/sw.js";
const cacheName = (version: string, vendor = ""): string => precacheCacheName(SCRIPT, version, vendor);
const keyOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

function cacheFixture() {
  const stores = new Map<string, Map<string, Response>>();
  const deleted: string[] = [];
  const storage = {
    open: async (name: string) => {
      let store = stores.get(name);
      if (!store) {
        store = new Map<string, Response>();
        stores.set(name, store);
      }
      const current = store;
      return {
        match: async (input: RequestInfo | URL) => current.get(keyOf(input))?.clone() ?? null,
        put: async (input: RequestInfo | URL, response: Response) => {
          const kept = response.clone();
          await response.arrayBuffer();
          current.set(keyOf(input), kept);
        },
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => {
      deleted.push(name);
      return stores.delete(name);
    },
  } as unknown as CacheStorage;
  return { storage, stores, deleted };
}

function responseFor(url: string, vendor = ""): Response {
  const path = new URL(url).pathname;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const html: Record<string, string> = {
    "index.html": '<title>Zeolite</title><div id="zl-status">Zeolite engine</div><iframe id="zl-frame"></iframe>',
    "devtools.html": '<title>Zeolite DevTools</title><section id="doctorPanel"></section>',
    "guest-host.html": '<title>Zeolite Guest Host</title><p>connecting to the engine service worker</p>',
  };
  const type = path.endsWith(".wasm") ? "application/wasm" :
    path.endsWith(".html") ? "text/html" :
    path.endsWith(".kdl") ? "text/plain" : "text/javascript";
  const body = (vendor ? vendor + ":" : "") + (html[name] ?? "body:" + path);
  return new Response(body, { status: 200, headers: { "content-type": type } });
}

function fixture(script = SCRIPT) {
  const caches = cacheFixture();
  let now = 0;
  let failPath = "";
  let htmlPath = "";
  let vendor = "";
  const doFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = keyOf(input);
    const path = new URL(url).pathname;
    if (path === failPath) return new Response("missing", { status: 503 });
    if (path === htmlPath) return new Response("<html>fallback</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    return responseFor(url, vendor);
  });
  const runtimeFor = (nextScript: string, offline = false) => createEnginePrecache({
    scriptUrl: () => nextScript,
    version: () => "build-a",
    vendorVersion: async () => {
      if (offline) throw new Error("offline");
      return vendor;
    },
    storage: () => caches.storage,
    doFetch,
    now: () => now,
  });
  const runtime = runtimeFor(script);
  return {
    ...caches,
    runtime,
    runtimeFor,
    doFetch,
    setNow: (value: number) => { now = value; },
    setFailPath: (value: string) => { failPath = value; },
    setHtmlPath: (value: string) => { htmlPath = value; },
    setVendor: (value: string) => { vendor = value; },
  };
}

describe("engine precache manifest", () => {
  it("covers static dist files, exact root aliases and vendored transports", () => {
    const entries = precacheEntries(SCRIPT);
    expect(entries).toHaveLength(30);
    expect(entries).toContain("https://engine.test/zlsw/codec.js");
    expect(entries).not.toContain("https://engine.test/codec.js");
    expect(entries).toContain("https://engine.test/zlsw/evalrw.js");
    expect(entries).toContain("https://engine.test/evalrw.js");
    expect(entries).toContain("https://engine.test/zlsw/rewriter_wasm_bg.wasm");
    expect(entries).toContain("https://engine.test/rewriter_wasm_bg.wasm");
    expect(entries).toContain("https://engine.test/rules.kdl");
    expect(entries).toContain("https://engine.test/libcurl/index.mjs");
    expect(entries).toContain("https://engine.test/epoxy/epoxy.js");
    expect(entries).toContain("https://engine.test/epoxy/epoxy.wasm");
    expect(entries).not.toContain("https://engine.test/zlsw/hooks/x-passkey.js");
    expect(entries).not.toContain("https://engine.test/zlsw/adblock_wasm_bg.wasm");
    expect(entries).not.toContain("https://engine.test/zlsw/sw.js");
    expect(entries).not.toContain("https://engine.test/zlsw/navset");
    expect(entries).not.toContain("https://engine.test/zlsw/devtools.html");
    expect(entries).not.toContain("https://engine.test/devtools.html");
    expect(entries).toContain("https://engine.test/zlsw/guest-host.html");
    expect(entries).toContain("https://engine.test/guest-host.html");
    expect(entries).not.toContain("https://engine.test/index.html");
    expect(entries).not.toContain("https://engine.test/libcurl/index.js");
  });

  it("resolves sibling assets from a subpath worker without losing location.href", () => {
    const entries = precacheEntries("https://engine.test/.well-known/engine/sw.js");
    expect(entries).toContain("https://engine.test/.well-known/engine/codec.js");
    expect(entries).toContain("https://engine.test/libcurl/index.mjs");
    expect(precacheEntries("https://engine.test/.well-known/engine/rewrite-worker.js")).toEqual(entries);
  });
});

describe("vendor fingerprint fetch", () => {
  it("sends same-origin credentials through the gate", async () => {
    const vendor = "a".repeat(64);
    const doFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(vendor, { status: 200, headers: { "content-type": "text/plain" } }),
    );
    vi.stubGlobal("self", { location: { href: SCRIPT } });
    vi.stubGlobal("fetch", doFetch);
    try {
      await expect(servedVendorVersion()).resolves.toBe(vendor);
      expect(doFetch.mock.calls[0][0]).toBe("precache-vendor-sha");
      expect(doFetch.mock.calls[0][1]?.credentials).toBe("same-origin");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("memoizes 404 responses so missing vendor sha is only fetched once", async () => {
    const doFetch = vi.fn(async () => new Response("not found", { status: 404 }));
    vi.stubGlobal("self", { location: { href: SCRIPT } });
    vi.stubGlobal("fetch", doFetch);
    try {
      await expect(servedVendorVersion()).resolves.toBe("");
      await expect(servedVendorVersion()).resolves.toBe("");
      expect(doFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("engine precache warm and request reads", () => {
  it("warms every entry once, dedupes concurrent runs and serves exact aliases from cache", async () => {
    const f = fixture();
    const first = f.runtime.warm();
    const second = f.runtime.warm();
    expect(second).toBe(first);
    const report = await first;
    expect(report).toMatchObject({ cached: 37, total: 37, failed: [], complete: true });
    expect(f.doFetch).toHaveBeenCalledTimes(37);

    const canonical = await f.runtime.fetch(new Request("https://engine.test/zlsw/evalrw.js"))!;
    const alias = await f.runtime.fetch(new Request("https://engine.test/evalrw.js"))!;
    expect(await canonical.text()).toBe("body:/zlsw/evalrw.js");
    expect(await alias.text()).toBe("body:/evalrw.js");
    expect(f.doFetch).toHaveBeenCalledTimes(37);

    f.setNow(PRECACHE_RETRY_MS - 1);
    await f.runtime.warm();
    expect(f.doFetch).toHaveBeenCalledTimes(37);
    f.setNow(PRECACHE_RETRY_MS);
    const later = await f.runtime.warm();
    expect(later.complete).toBe(true);
    expect(f.doFetch).toHaveBeenCalledTimes(37);
  });

  it("stores a request miss and serves the next request without network", async () => {
    const f = fixture();
    const request = () => new Request("https://engine.test/libcurl/index.mjs");
    const miss = await f.runtime.fetch(request())!;
    expect(await miss.text()).toBe("body:/libcurl/index.mjs");
    expect(f.doFetch).toHaveBeenCalledTimes(1);
    const hit = await f.runtime.fetch(request())!;
    expect(await hit.text()).toBe("body:/libcurl/index.mjs");
    expect(f.doFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps partial successes, backs off, retries only missing files and then cleans old versions", async () => {
    const f = fixture();
    const old = cacheName("old-build");
    f.stores.set(old, new Map([["old", new Response("old")]]));
    f.stores.set("zeolite-engine-v1", new Map([["choice", new Response("libcurl")]]));
    f.setFailPath("/zlsw/seam_wasm_bg.wasm");

    const partial = await f.runtime.warm();
    expect(partial.complete).toBe(false);
    expect(partial.cached).toBe(36);
    expect(partial.failed).toEqual(["https://engine.test/zlsw/seam_wasm_bg.wasm"]);
    expect(f.deleted).toEqual([]);
    const calls = f.doFetch.mock.calls.length;

    f.setNow(PRECACHE_RETRY_MS - 1);
    expect(await f.runtime.warm()).toBe(partial);
    expect(f.doFetch).toHaveBeenCalledTimes(calls);

    f.setFailPath("");
    f.setNow(PRECACHE_RETRY_MS);
    const complete = await f.runtime.warm();
    expect(complete.complete).toBe(true);
    expect(complete.cached).toBe(37);
    expect(f.doFetch).toHaveBeenCalledTimes(calls + 1);
    expect(f.deleted).toEqual([old]);
    expect(f.stores.has("zeolite-engine-v1")).toBe(true);
  });

  it("rejects HTML fallbacks without poisoning the cache", async () => {
    const f = fixture();
    f.setHtmlPath("/zlsw/codec.js");
    const report = await f.runtime.warm();
    expect(report.complete).toBe(false);
    expect(report.failed).toContain("https://engine.test/zlsw/codec.js");
    const store = f.stores.get(cacheName("build-a"))!;
    expect(store.has("https://engine.test/zlsw/codec.js")).toBe(false);

    const first = await f.runtime.fetch(new Request("https://engine.test/zlsw/codec.js"))!;
    expect(first.headers.get("content-type")).toBe("text/html");
    const second = await f.runtime.fetch(new Request("https://engine.test/zlsw/codec.js"))!;
    expect(second.headers.get("content-type")).toBe("text/html");
    expect(store.has("https://engine.test/zlsw/codec.js")).toBe(false);
  });

  it("rejects gate HTML for root HTML aliases and sends same-origin credentials", async () => {
    const f = fixture();
    const url = "https://engine.test/guest-host.html";
    f.setHtmlPath("/guest-host.html");
    const report = await f.runtime.warm();
    expect(report.complete).toBe(false);
    expect(report.failed).toContain(url);
    expect(f.stores.get(cacheName("build-a"))!.has(url)).toBe(false);
    for (const call of f.doFetch.mock.calls) {
      expect((call[0] as Request).credentials).toBe("same-origin");
    }
  });

  it("bypasses dynamic routes, foreign origins and query requests", async () => {
    const f = fixture();
    expect(f.runtime.fetch(new Request("https://engine.test/zlsw/navset"))).toBeNull();
    expect(f.runtime.fetch(new Request("https://engine.test/zlsw/not-static.js"))).toBeNull();
    expect(f.runtime.fetch(new Request("https://foreign.test/zlsw/codec.js"))).toBeNull();
    const query = await f.runtime.fetch(new Request("https://engine.test/zlsw/codec.js?raw=1"))!;
    expect(await query.text()).toBe("body:/zlsw/codec.js");
    const post = await f.runtime.fetch(new Request("https://engine.test/zlsw/codec.js", { method: "POST" }))!;
    expect(await post.text()).toBe("body:/zlsw/codec.js");
    expect(f.doFetch).toHaveBeenCalledTimes(2);
    expect(f.stores.get(cacheName("build-a"))?.size ?? 0).toBe(0);
  });

  it("falls back to network when CacheStorage fails and never rejects warmup", async () => {
    const f = fixture();
    const broken = {
      open: async () => { throw new Error("storage denied"); },
      keys: async () => { throw new Error("storage denied"); },
      delete: async () => false,
    } as unknown as CacheStorage;
    const runtime = createEnginePrecache({
      scriptUrl: () => SCRIPT,
      version: () => "build-a",
      vendorVersion: async () => "",
      storage: () => broken,
      doFetch: f.doFetch,
      now: () => 0,
    });
    const response = await runtime.fetch(new Request("https://engine.test/epoxy/epoxy.js"))!;
    expect(await response.text()).toBe("body:/epoxy/epoxy.js");
    const report = await runtime.warm();
    expect(report.complete).toBe(false);
  });

  it("refreshes the vendor after an earlier runtime resolution", async () => {
    const f = fixture();
    const vendorA = "a".repeat(64);
    const vendorB = "b".repeat(64);
    let releaseFirst: (value: string) => void = () => {};
    const first = new Promise<string>((resolve) => { releaseFirst = resolve; });
    const vendorVersion = vi.fn()
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce(vendorB);
    const runtime = createEnginePrecache({
      scriptUrl: () => SCRIPT,
      version: () => "build-a",
      vendorVersion,
      storage: () => f.storage,
      doFetch: f.doFetch,
      now: () => 0,
    });
    const pending = runtime.fetch(new Request("https://engine.test/zlsw/codec.js"))!;
    const warming = runtime.warm();
    expect(vendorVersion).toHaveBeenCalledTimes(1);
    releaseFirst(vendorA);
    await pending;
    expect((await warming).complete).toBe(true);
    expect(vendorVersion).toHaveBeenCalledTimes(2);
    const calls = f.doFetch.mock.calls.length;
    const hit = await runtime.fetch(new Request("https://engine.test/zlsw/seam_wasm_bg.wasm"))!;
    expect(await hit.text()).toBe("body:/zlsw/seam_wasm_bg.wasm");
    expect(f.doFetch).toHaveBeenCalledTimes(calls);
  });

  it("keeps canonical and alternate worker caches independent", async () => {
    const f = fixture();
    const alternateScript = "https://engine.test/.well-known/engine/sw.js";
    const vendorA = "a".repeat(64);
    const vendorB = "b".repeat(64);
    f.setVendor(vendorA);
    expect((await f.runtime.warm()).complete).toBe(true);
    const alternate = f.runtimeFor(alternateScript);
    expect((await alternate.warm()).complete).toBe(true);

    f.setVendor(vendorB);
    f.setNow(PRECACHE_RETRY_MS);
    expect((await alternate.warm()).complete).toBe(true);
    const calls = f.doFetch.mock.calls.length;

    const canonicalOffline = f.runtimeFor(SCRIPT, true);
    const canonical = await canonicalOffline.fetch(new Request("https://engine.test/zlsw/seam_wasm_bg.wasm"))!;
    expect(await canonical.text()).toBe(vendorA + ":body:/zlsw/seam_wasm_bg.wasm");
    expect(f.doFetch).toHaveBeenCalledTimes(calls);

    const dedicatedOffline = f.runtimeFor("https://engine.test/zlsw/rewrite-worker.js", true);
    const dedicated = await dedicatedOffline.fetch(new Request("https://engine.test/zlsw/seam_wasm_bg.wasm"))!;
    expect(await dedicated.text()).toBe(vendorA + ":body:/zlsw/seam_wasm_bg.wasm");
    expect(f.doFetch).toHaveBeenCalledTimes(calls);

    const alternateOffline = f.runtimeFor(alternateScript, true);
    const alternateHit = await alternateOffline.fetch(new Request("https://engine.test/.well-known/engine/seam_wasm_bg.wasm"))!;
    expect(await alternateHit.text()).toBe(vendorB + ":body:/.well-known/engine/seam_wasm_bg.wasm");
    expect(f.doFetch).toHaveBeenCalledTimes(calls);
  });

  it("uses the refreshing vendor during resolution and download", async () => {
    const f = fixture();
    const vendorA = "a".repeat(64);
    const vendorB = "b".repeat(64);
    let now = 0;
    let vendor = vendorA;
    let holdWarm = false;
    const pendingWarm: Array<() => void> = [];
    let releaseVendor: (value: string) => void = () => {};
    const secondVendor = new Promise<string>((resolve) => { releaseVendor = resolve; });
    const vendorVersion = vi.fn()
      .mockResolvedValueOnce(vendorA)
      .mockImplementationOnce(() => secondVendor);
    const doFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (holdWarm && (input as Request).cache === "no-cache") {
        await new Promise<void>((resolve) => pendingWarm.push(resolve));
      }
      return responseFor(keyOf(input), vendor);
    });
    const runtime = createEnginePrecache({
      scriptUrl: () => SCRIPT,
      version: () => "build-a",
      vendorVersion,
      storage: () => f.storage,
      doFetch,
      now: () => now,
    });
    expect((await runtime.warm()).complete).toBe(true);

    vendor = vendorB;
    holdWarm = true;
    now = PRECACHE_RETRY_MS;
    const warming = runtime.warm();
    await Promise.resolve();
    expect(vendorVersion).toHaveBeenCalledTimes(2);
    const duringResolution = runtime.fetch(new Request("https://engine.test/zlsw/codec.js"))!;
    releaseVendor(vendorB);
    for (let i = 0; i < 12 && pendingWarm.length < 3; i++) await Promise.resolve();
    expect(pendingWarm).toHaveLength(3);
    const duringDownload = runtime.fetch(new Request("https://engine.test/zlsw/worker-prelude.js"))!;

    holdWarm = false;
    for (const release of pendingWarm.splice(0)) release();
    const [first, second, report] = await Promise.all([duringResolution, duringDownload, warming]);
    expect(report.complete).toBe(true);
    expect(await first.text()).toBe(vendorB + ":body:/zlsw/codec.js");
    expect(await second.text()).toBe(vendorB + ":body:/zlsw/worker-prelude.js");
    expect(vendorVersion).toHaveBeenCalledTimes(2);
  });

  it("separates vendor versions and uses the last complete cache only offline", async () => {
    const f = fixture();
    const vendorA = "a".repeat(64);
    const vendorB = "b".repeat(64);
    const cacheA = cacheName("build-a", vendorA);
    const cacheB = cacheName("build-a", vendorB);
    f.setVendor(vendorA);
    expect((await f.runtime.warm()).complete).toBe(true);
    expect(f.stores.has(cacheA)).toBe(true);

    f.setVendor(vendorB);
    f.setFailPath("/zlsw/seam_wasm_bg.wasm");
    f.setNow(PRECACHE_RETRY_MS);
    const partial = await f.runtime.warm();
    expect(partial.complete).toBe(false);
    expect(partial.cached).toBe(36);
    expect(f.stores.has(cacheA)).toBe(true);
    expect(f.stores.has(cacheB)).toBe(true);
    f.setFailPath("");
    const beforeCurrent = f.doFetch.mock.calls.length;
    const current = await f.runtime.fetch(new Request("https://engine.test/zlsw/seam_wasm_bg.wasm"))!;
    expect(await current.text()).toBe(vendorB + ":body:/zlsw/seam_wasm_bg.wasm");
    expect(f.doFetch).toHaveBeenCalledTimes(beforeCurrent + 1);
    const calls = f.doFetch.mock.calls.length;

    const offline = createEnginePrecache({
      scriptUrl: () => SCRIPT,
      version: () => "build-a",
      vendorVersion: async () => { throw new Error("offline"); },
      storage: () => f.storage,
      doFetch: f.doFetch,
      now: () => 0,
    });
    const response = await offline.fetch(new Request("https://engine.test/zlsw/seam_wasm_bg.wasm"))!;
    expect(await response.text()).toBe(vendorA + ":body:/zlsw/seam_wasm_bg.wasm");
    expect(f.doFetch).toHaveBeenCalledTimes(calls);
  });
});
