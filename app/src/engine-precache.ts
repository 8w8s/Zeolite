/// <reference lib="webworker" />
import { ASSETS, type Asset } from "./doctor";
import { ZEOLITE_VERSION } from "./version";

declare const self: ServiceWorkerGlobalScope;

const PRECACHE_PREFIX = "zeolite-precache-v1:";
export const PRECACHE_RETRY_MS = 60_000;

const STATE_CACHE = PRECACHE_PREFIX + "state";
const STATE_PATH = "/__zl_precache_state__";

const WARM_CONCURRENCY = 3;
const ROOT_ALIASES = new Set([
  "bootstrap.js",
  "bootstrap-eval.js",
  "bootstrap-postmsg.js",
  "evalrw.js",
  "guest-host.html",
  "rewriter_wasm.js",
  "rewriter_wasm_bg.wasm",
  "rules.kdl",
  "policy.kdl",
  "siteconfig.kdl",
]);

const HTML_MARKERS: Readonly<Record<string, readonly string[]>> = {
  "index.html": ["Zeolite engine", "zl-status", "zl-frame"],
  "devtools.html": ["Zeolite DevTools", "doctorPanel"],
  "guest-host.html": ["Zeolite Guest Host", "connecting to the engine service worker"],
};

type PrecacheAsset = Pick<Asset, "path" | "resolve">;

// Dist entries absent from Doctor's core probes.
const LAZY_ASSETS = new Set([
  "adblock_wasm_bg.wasm",
  "devtools.html",
  "devtools.js",
  "bootstrap-embed.js",
  "bootstrap-swshim.js",
  "lazy-shims.js",
  "hooks/x-passkey.js",
]);

const EXTRA_ASSETS: readonly PrecacheAsset[] = [
  { path: "bootstrap-eval.js", resolve: "sibling" },
  { path: "bootstrap-postmsg.js", resolve: "sibling" },
  { path: "evalrw.js", resolve: "sibling" },
  { path: "guest-host.html", resolve: "sibling" },
  { path: "index.html", resolve: "sibling" },
  { path: "main.js", resolve: "sibling" },
  { path: "modulepreload-polyfill.js", resolve: "sibling" },
  { path: "policy.kdl", resolve: "sibling" },
  { path: "rewrite-worker.js", resolve: "sibling" },
  { path: "rewriter_wasm.js", resolve: "sibling" },
  { path: "rules.kdl", resolve: "sibling" },
  { path: "siteconfig.kdl", resolve: "sibling" },
];

export interface PrecacheReport {
  cached: number;
  total: number;
  failed: string[];
  complete: boolean;
}

interface EnginePrecacheDeps {
  scriptUrl: () => string;
  version: () => string;
  vendorVersion: () => Promise<string>;
  storage: () => CacheStorage;
  doFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
}

interface EnginePrecache {
  warm: () => Promise<PrecacheReport>;
  fetch: (request: Request, fallback?: () => Promise<Response>) => Promise<Response> | null;
}

function cleanUrl(value: string | URL): string {
  const url = new URL(value);
  url.search = "";
  url.hash = "";
  return url.href;
}

function requestKey(url: URL): string {
  return url.origin + url.pathname;
}

function assetUrl(asset: PrecacheAsset, base: URL): string {
  if (asset.resolve === "root") {
    return new URL("/" + asset.path.replace(/^[/]+/, ""), base.origin).href;
  }
  if (asset.resolve === "script") return base.href;
  return new URL(asset.path, base).href;
}

export function precacheEntries(scriptUrl: string): string[] {
  const base = new URL(scriptUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new TypeError("precache requires an HTTP worker URL");
  }
  const assets: readonly PrecacheAsset[] = [
    ...ASSETS.filter((asset) => asset.resolve !== "script" && !LAZY_ASSETS.has(asset.path)).map((asset) => ({
      path: asset.path,
      resolve: asset.resolve,
    })),
    ...EXTRA_ASSETS.filter((asset) => !LAZY_ASSETS.has(asset.path)),
  ];
  const entries = new Set<string>();
  for (const asset of assets) {
    entries.add(cleanUrl(assetUrl(asset, base)));
    if (asset.resolve === "sibling" && ROOT_ALIASES.has(asset.path)) {
      entries.add(cleanUrl(new URL("/" + asset.path, base.origin)));
    }
  }
  return [...entries];
}

async function cacheable(url: string, response: Response): Promise<boolean> {
  if (response.status !== 200 || response.redirected) return false;
  const path = new URL(url).pathname;
  const mime = (response.headers.get("content-type") ?? "").toLowerCase().split(";")[0].trim();
  if (path.endsWith(".wasm")) return mime === "application/wasm";
  if (path.endsWith(".html")) {
    if (mime !== "text/html") return false;
    const name = path.slice(path.lastIndexOf("/") + 1);
    const markers = HTML_MARKERS[name];
    if (!markers) return false;
    try {
      const body = await response.clone().text();
      return markers.every((marker) => body.includes(marker));
    } catch {
      return false;
    }
  }
  return mime !== "text/html";
}

function channelFor(scriptUrl: string): string {
  const path = new URL(scriptUrl).pathname;
  return path.slice(0, path.lastIndexOf("/") + 1);
}

function channelPrefix(scriptUrl: string): string {
  return PRECACHE_PREFIX + encodeURIComponent(channelFor(scriptUrl)) + ":";
}

export function precacheCacheName(scriptUrl: string, version: string, vendor: string): string {
  return channelPrefix(scriptUrl) + version + (vendor ? ":" + vendor : "");
}

function stateKey(scriptUrl: string): string {
  const url = new URL(scriptUrl);
  return url.origin + STATE_PATH + "?channel=" + encodeURIComponent(channelFor(scriptUrl));
}

async function warmOnce(deps: EnginePrecacheDeps, urls: string[], name: string): Promise<PrecacheReport> {
  let cache: Cache;
  try {
    cache = await deps.storage().open(name);
  } catch {
    return { cached: 0, total: urls.length, failed: [...urls], complete: false };
  }

  let cursor = 0;
  let cached = 0;
  const failed: string[] = [];
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= urls.length) return;
      const url = urls[index];
      try {
        const hit = await cache.match(url);
        if (hit) {
          cached++;
          continue;
        }
        const request = new Request(url, {
          method: "GET",
          cache: "no-cache", // revalidate against server so new builds never cache stale disk entries
          credentials: "same-origin",
          redirect: "manual",
        });
        const response = await deps.doFetch(request);
        if (!(await cacheable(url, response))) {
          failed.push(url);
          continue;
        }
        await cache.put(url, response.clone());
        cached++;
      } catch {
        failed.push(url);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(WARM_CONCURRENCY, urls.length) }, () => worker()),
  );

  if (failed.length === 0) {
    try {
      const state = await deps.storage().open(STATE_CACHE);
      await state.put(stateKey(deps.scriptUrl()), new Response(name));
    } catch {
      failed.push("state");
    }
  }
  if (failed.length === 0) {
    try {
      const names = await deps.storage().keys();
      const prefix = channelPrefix(deps.scriptUrl());
      await Promise.all(names
        .filter((entry) =>
          entry.startsWith(prefix) && entry !== name && entry !== STATE_CACHE,
        )
        .map(async (entry) => {
          try {
            await deps.storage().delete(entry);
          } catch {
            failed.push(entry);
          }
        }));
    } catch {
      failed.push("cleanup");
    }
  }
  return { cached, total: urls.length, failed, complete: failed.length === 0 };
}

export function createEnginePrecache(deps: EnginePrecacheDeps): EnginePrecache {
  let manifestScript = "";
  let urls: string[] = [];
  let keys = new Set<string>();
  const manifest = (): string[] => {
    const script = deps.scriptUrl();
    if (script !== manifestScript) {
      urls = precacheEntries(script);
      keys = new Set(urls.map((url) => requestKey(new URL(url))));
      manifestScript = script;
    }
    return urls;
  };

  let resolvedName: string | null = null;
  let resolvingName: Promise<string> | null = null;
  let openedCacheName = "";
  let openedCachePromise: Promise<Cache> | null = null;
  const openCached = (name: string): Promise<Cache> => {
    if (openedCachePromise && openedCacheName === name) return openedCachePromise;
    openedCacheName = name;
    const p = deps.storage().open(name).catch((err) => {
      if (openedCachePromise === p) openedCachePromise = null;
      throw err;
    });
    openedCachePromise = p;
    return p;
  };
  const baseName = (): string => precacheCacheName(deps.scriptUrl(), deps.version(), "");
  const storedName = async (): Promise<string | null> => {
    try {
      const state = await deps.storage().open(STATE_CACHE);
      const hit = await state.match(stateKey(deps.scriptUrl()));
      if (!hit) return null;
      const name = (await hit.text()).trim();
      const base = baseName();
      return name === base || name.startsWith(base + ":") ? name : null;
    } catch {
      return null;
    }
  };
  const resolveName = (refresh: boolean): Promise<string> => {
    if (resolvingName) {
      if (!refresh) return resolvingName;
      return resolvingName.then(() => resolveName(true));
    }
    if (resolvedName !== null && !refresh) return Promise.resolve(resolvedName);
    const run = (async (): Promise<string> => {
      let name = resolvedName;
      try {
        const vendor = (await deps.vendorVersion()).trim();
        if (vendor && !/^[0-9a-f]{64}$/.test(vendor)) {
          throw new Error("invalid vendor version");
        }
        name = precacheCacheName(deps.scriptUrl(), deps.version(), vendor);
      } catch {
        if (name === null) name = await storedName();
        if (name === null) name = baseName();
      }
      if (!refresh) resolvedName = name;
      return name;
    })();
    resolvingName = run;
    const clear = (): void => {
      if (resolvingName === run) resolvingName = null;
    };
    void run.then(clear, clear);
    return run;
  };

  let inflight: Promise<PrecacheReport> | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let lastReport: PrecacheReport = { cached: 0, total: 0, failed: [], complete: false };

  const warm = (): Promise<PrecacheReport> => {
    if (inflight) return inflight;
    const now = deps.now();
    if (now < lastAttempt + PRECACHE_RETRY_MS) return Promise.resolve(lastReport);
    lastAttempt = now;
    let currentUrls: string[] = [];
    let candidateName = "";
    const run = Promise.resolve()
      .then(async () => {
        currentUrls = manifest();
        if (currentUrls.length === 0) throw new Error("empty precache manifest");
        candidateName = await resolveName(true);
        resolvedName = candidateName;
        return warmOnce(deps, currentUrls, candidateName);
      })
      .then((report) => {
        resolvedName = candidateName;
        lastReport = report;
        return report;
      })
      .catch((error: unknown) => {
        lastReport = {
          cached: 0,
          total: currentUrls.length,
          failed: [String(error)],
          complete: false,
        };
        return lastReport;
      })
      .finally(() => {
        if (inflight === run) inflight = null;
      });
    inflight = run;
    return run;
  };

  const fetch = (request: Request, fallback?: () => Promise<Response>): Promise<Response> | null => {
    let url: URL;
    let base: URL;
    try {
      url = new URL(request.url);
      base = new URL(deps.scriptUrl());
    } catch {
      return null;
    }
    if (url.origin !== base.origin) return null;
    manifest();
    const key = requestKey(url);
    if (!keys.has(key)) return null;
    if (request.method !== "GET" || url.search || request.cache === "reload" || request.cache === "no-store") {
      return Promise.resolve(fallback ? fallback() : deps.doFetch(request));
    }
    return (async (): Promise<Response> => {
      let cache: Cache | null = null;
      try {
        const name = await resolveName(false);
        cache = await openCached(name);
        const hit = await cache.match(key);
        if (hit) return hit;
      } catch {
        cache = null;
      }
      const response = await (fallback ? fallback() : deps.doFetch(request));
      if (cache && (await cacheable(key, response))) {
        if (key.endsWith(".wasm")) {
          void cache.put(key, response.clone()).catch(() => {});
        } else {
          try {
            await cache.put(key, response.clone());
          } catch {
          }
        }
      }
      return response;
    })();
  };

  return { warm, fetch };
}

let vendorShaMissing = false;

export async function servedVendorVersion(): Promise<string> {
  if (vendorShaMissing) return "";
  const response = await fetch("precache-vendor-sha", {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "manual",
  });
  if (response.status === 404) {
    vendorShaMissing = true;
    return "";
  }
  if (!response.ok || response.redirected) throw new Error("vendor version unavailable");
  const value = (await response.text()).trim();
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid vendor version");
  return value;
}

export const enginePrecache = createEnginePrecache({
  scriptUrl: () => self.location.href,
  version: () => ZEOLITE_VERSION,
  vendorVersion: servedVendorVersion,
  storage: () => caches,
  doFetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
});

export function fetchWithPrecache(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let request: Request;
  try {
    const base = typeof self !== "undefined" ? self.location?.href : "";
    request = new Request(typeof input === "string" && base ? new URL(input, base) : input, init);
  } catch {
    return fetch(input, init);
  }
  return enginePrecache.fetch(request, () => fetch(input, init)) ?? fetch(input, init);
}
