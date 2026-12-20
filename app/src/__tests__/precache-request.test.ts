import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () => new Response("unexpected proxied fetch", { status: 500 }),
  },
}));

import { handleFetch, hookAssetBody } from "../request";
import { fetchWithPrecache, precacheCacheName } from "../engine-precache";
import { setScheme } from "../codec";
import { ZEOLITE_VERSION } from "../swstate";
import { applyRules, loadRules, rulesResetForTests } from "../rules";
import { workerPrelude } from "../transform";
import { init as initVendoredTransport, reset as resetVendoredTransport, setEngine as setVendoredEngine } from "../libcurl-transport-vendored";

const ORIGIN = "https://w.example.org";
const SCRIPT = ORIGIN + "/zlsw/sw.js";
const VENDOR = "c".repeat(64);
const CACHE = precacheCacheName(SCRIPT, ZEOLITE_VERSION, VENDOR);
const keyOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? new URL(input, SCRIPT).href : input instanceof URL ? input.href : input.url;

function cachesFixture() {
  const stores = new Map<string, Map<string, Response>>();
  const store = (name: string) => {
    let value = stores.get(name);
    if (!value) {
      value = new Map<string, Response>();
      stores.set(name, value);
    }
    return value;
  };
  const storage = {
    open: async (name: string) => {
      const current = store(name);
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
    delete: async (name: string) => stores.delete(name),
  } as unknown as CacheStorage;
  return { storage, stores, store };
}

function responseFor(input: RequestInfo | URL): Response {
  const path = new URL(keyOf(input)).pathname;
  if (path.endsWith("/precache-vendor-sha")) {
    return new Response(VENDOR, { status: 200, headers: { "content-type": "text/plain" } });
  }
  const type = path.endsWith(".wasm") ? "application/wasm" :
    path.endsWith(".html") ? "text/html" : "text/javascript";
  return new Response("network:" + path, { status: 200, headers: { "content-type": type } });
}

function fetchEvent(url: string) {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: new Request(url),
    clientId: "",
    resultingClientId: "",
    respondWith: (value: Response | Promise<Response>) => { armed.push(Promise.resolve(value)); },
    waitUntil: () => {},
  } as unknown as FetchEvent;
  handleFetch(ev);
  expect(armed).toHaveLength(1);
  return armed[0];
}

describe("engine request precache integration", () => {
  let caches: ReturnType<typeof cachesFixture>;
  let doFetch: ReturnType<typeof vi.fn>;
  const assetCalls = (): number => doFetch.mock.calls.filter((call) =>
    !keyOf(call[0] as RequestInfo | URL).endsWith("/precache-vendor-sha"),
  ).length;

  beforeEach(() => {
    resetVendoredTransport();
    setVendoredEngine("libcurl");
    setScheme("/j/");
    caches = cachesFixture();
    doFetch = vi.fn(async (input: RequestInfo | URL) => responseFor(input));
    vi.stubGlobal("caches", caches.storage);
    vi.stubGlobal("fetch", doFetch);
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: SCRIPT },
      registration: { scope: ORIGIN + "/", active: { scriptURL: SCRIPT } },
      clients: { get: async () => null },
    });
  });

  afterEach(() => {
    resetVendoredTransport();
    setVendoredEngine("libcurl");
    delete (globalThis as Record<string, unknown>).__precacheEpoxyInit;
    rulesResetForTests();
    setScheme("/j/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("serves a vendored libcurl request from CacheStorage", async () => {
    const url = ORIGIN + "/libcurl/index.mjs";
    caches.store(CACHE).set(url, new Response("cached:libcurl", {
      headers: { "content-type": "text/javascript" },
    }));
    const response = await fetchEvent(url);
    expect(await response.text()).toBe("cached:libcurl");
    expect(assetCalls()).toBe(0);
  });

  it("serves canonical and root alias keys without crossing their bodies", async () => {
    const canonical = ORIGIN + "/zlsw/evalrw.js";
    const alias = ORIGIN + "/evalrw.js";
    caches.store(CACHE).set(canonical, new Response("cached:canonical", {
      headers: { "content-type": "text/javascript" },
    }));
    caches.store(CACHE).set(alias, new Response("cached:alias", {
      headers: { "content-type": "text/javascript" },
    }));
    expect(await (await fetchEvent(canonical)).text()).toBe("cached:canonical");
    expect(await (await fetchEvent(alias)).text()).toBe("cached:alias");
    expect(assetCalls()).toBe(0);
  });

  it("stores an epoxy network miss and serves the next request from cache", async () => {
    const url = ORIGIN + "/epoxy/epoxy.js";
    const first = await fetchEvent(url);
    expect(await first.text()).toBe("network:/epoxy/epoxy.js");
    expect(assetCalls()).toBe(1);
    expect(caches.store(CACHE).has(url)).toBe(true);

    const second = await fetchEvent(url);
    expect(await second.text()).toBe("network:/epoxy/epoxy.js");
    expect(assetCalls()).toBe(1);
  });

  it("serves injected hooks from their canonical cached bundle path", async () => {
    const url = ORIGIN + "/zlsw/hooks/x-passkey.js";
    caches.store(CACHE).set(url, new Response("cached:hook", {
      headers: { "content-type": "text/javascript" },
    }));
    await expect(hookAssetBody("/hooks/x-passkey.js")).resolves.toBe("cached:hook");
    expect(assetCalls()).toBe(0);
  });

  it("serves plain devtools HTML but keeps embed queries on network", async () => {
    const url = ORIGIN + "/zlsw/devtools.html";
    caches.store(CACHE).set(url, new Response("cached:devtools", {
      headers: { "content-type": "text/html" },
    }));
    const plain = await fetchEvent(url);
    expect(await plain.text()).toBe("cached:devtools");
    expect(assetCalls()).toBe(0);

    const embed = await fetchEvent(url + "?embed=xylene");
    expect(await embed.text()).toBe("network:/zlsw/devtools.html");
    expect(assetCalls()).toBe(1);
  });

  it("keeps relative network inputs while caching their absolute keys", async () => {
    const response = await fetchWithPrecache("/rules.kdl", { cache: "no-cache" });
    expect(await response.text()).toBe("network:/rules.kdl");
    const call = doFetch.mock.calls.find((entry) => keyOf(entry[0] as RequestInfo | URL).endsWith("/rules.kdl"));
    expect(call?.[0]).toBe("/rules.kdl");
    expect(caches.store(CACHE).has(ORIGIN + "/rules.kdl")).toBe(true);
  });

  it("serves worker-internal rules.kdl from CacheStorage", async () => {
    const url = ORIGIN + "/rules.kdl";
    caches.store(CACHE).set(url, new Response('block "cached.example"', {
      headers: { "content-type": "text/plain" },
    }));
    rulesResetForTests();
    const rules = await loadRules();
    expect(applyRules(rules, "https://cached.example/x", "fetch").action).toBe("block");
    expect(assetCalls()).toBe(0);
  });

  it("serves worker-internal worker-prelude.js from CacheStorage", async () => {
    const url = ORIGIN + "/zlsw/worker-prelude.js";
    caches.store(CACHE).set(url, new Response("cached:prelude", {
      headers: { "content-type": "text/javascript" },
    }));
    await expect(workerPrelude()).resolves.toBe("cached:prelude");
    expect(assetCalls()).toBe(0);
  });

  it("serves canonical and root guest host keys from cache", async () => {
    const canonical = ORIGIN + "/zlsw/guest-host.html";
    const alias = ORIGIN + "/guest-host.html";
    caches.store(CACHE).set(canonical, new Response("cached:canonical-guest", {
      headers: { "content-type": "text/html" },
    }));
    caches.store(CACHE).set(alias, new Response("cached:root-guest", {
      headers: { "content-type": "text/html" },
    }));
    expect(await (await fetchEvent(canonical)).text()).toBe("cached:canonical-guest");
    expect(await (await fetchEvent(alias)).text()).toBe("cached:root-guest");
    expect(assetCalls()).toBe(0);
  });

  it("serves the worker-internal libcurl bundle from CacheStorage", async () => {
    const url = ORIGIN + "/libcurl/index.mjs";
    const source = [
      "class StreamProto { stream_response() {} }",
      "class HttpProto extends StreamProto { request_async() {} }",
      "class LibcurlClient {",
      "  constructor() { this.session = new HttpProto(); this.ready = false; }",
      "  async init() { this.ready = true; }",
      "}",
      "export { LibcurlClient, LibcurlClient as default };",
    ].join("\n");
    caches.store(CACHE).set(url, new Response(source, {
      headers: { "content-type": "text/javascript" },
    }));
    setVendoredEngine("libcurl");
    await initVendoredTransport({ websocket: "wss://relay.example" });
    expect(assetCalls()).toBe(0);
  });

  it("serves worker-internal epoxy JavaScript and WASM from CacheStorage", async () => {
    const jsUrl = ORIGIN + "/epoxy/epoxy.js";
    const wasmUrl = ORIGIN + "/epoxy/epoxy.wasm";
    const source = [
      "class EpoxyClientOptions {}",
      "class EpoxyClient { constructor(transport, options) {} }",
      "class EpoxyHandlers {}",
      "async function __wbg_init(options) {",
      "  const value = options.module_or_path;",
      "  globalThis.__precacheEpoxyInit = value instanceof Response ? await value.text() : String(value);",
      "}",
      "export default __wbg_init;",
      "export { EpoxyClient, EpoxyClientOptions, EpoxyHandlers };",
    ].join("\n");
    caches.store(CACHE).set(jsUrl, new Response(source, {
      headers: { "content-type": "text/javascript" },
    }));
    caches.store(CACHE).set(wasmUrl, new Response("cached:wasm", {
      headers: { "content-type": "application/wasm" },
    }));
    setVendoredEngine("epoxy");
    await initVendoredTransport({ websocket: "wss://relay.example" });
    expect((globalThis as Record<string, unknown>).__precacheEpoxyInit).toBe("cached:wasm");
    expect(assetCalls()).toBe(0);
  });


});
