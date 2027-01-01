import { currentPrefix, decodePath, isWorkerDestination, recoverPath } from "../codec";
import { applySetCookie, cookieHeaderFor, flushJarPersist, jarHeaders, jarProfileState, type CookieRequestContext } from "../cookies";
import { DIAG } from "../diag";
import { mapRefreshHeader, stripHostile } from "../headers";
import { forwardedHeaders } from "./headers";
import { applyEngineCors } from "../cors";
import { planRange, ZL_RANGE_MAX } from "../range";
import { isCss, isHtml, isJs } from "../transform";
import { JS_TRANSFORM_DESTS } from "../transit";
import { cacheReason, cacheReasonsClear, cacheServed } from "../cachereasons";
import { memoClear, memoRemember } from "../memo";
import { BucketUsageIndex, ZL_PRETRANSFORMED, pretransformedTag, streamRangeSlice } from "../stream-cache";
import { ZEOLITE_BASE_VERSION, destUpgraded, getFpProfile, pushDocCookieView, siteDisabled, siteProfileFor } from "../swstate";
import { acceptLanguageValue, applyChUa, DEFAULT_LANGUAGES } from "../origin";
import { applyRules, loadRules, siteUaFor, type ResourceType } from "../rules";
import { loadPolicy } from "../policy";
import { classifyRtype, mergeRouteSearch, reqDest } from "./nav-helpers";
import { upstreamFetch } from "./upstream";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const ZL_PAGES = "zeolite-pages-v2";
const ZL_PAGE_INDEX = "zeolite-pages-index-v1";

const ZL_PAGES_PRE_CLIENT_ISOLATION = "zeolite-pages-v1";
let legacyPageCacheCleanup: Promise<void> | null = null;

export function discardLegacyPageCache(): Promise<void> {

  legacyPageCacheCleanup ??= Promise.resolve()
    .then(() => caches?.delete?.(ZL_PAGES_PRE_CLIENT_ISOLATION))
    .then(() => undefined)
    .catch(() => undefined);
  return legacyPageCacheCleanup;
}
const ZL_CACHED_AT = "x-zl-cached-at";
const ZL_PAGE_BYTES = "x-zl-page-bytes";
const ZL_BODY_BYTES = "x-zl-body-bytes";

export const ZL_FINAL_URL = "x-zl-final-url";

const ZL_VARY = "x-zl-vary";
const ZL_VARY_VALUES = "x-zl-vary-values";

export function stripInternalHeaders(h: Headers): Headers {
  const out = new Headers(h);
  out.delete(ZL_CACHED_AT);
  out.delete(ZL_PAGE_BYTES);
  out.delete(ZL_FINAL_URL);
  out.delete(ZL_VARY);
  out.delete(ZL_VARY_VALUES);
  out.delete(ZL_PRETRANSFORMED);
  return out;
}
const ZL_DEFAULT_TTL = 10 * 60 * 1000;
const ZL_PAGE_LIMIT = 60;
const ZL_PAGE_TOTAL_MAX = 32 * 1024 * 1024;
const ZL_PAGE_STORE_MAX = 4 * 1024 * 1024;

const ZL_ASSETS = "zeolite-assets-v1";
const ZL_ASSET_INDEX = "zeolite-assets-index-v1";

const ZL_ASSET_LIMIT = 2048;
const ZL_ASSET_TOTAL_MAX = 256 * 1024 * 1024;
const ZL_ASSET_STORE_MAX = 8 * 1024 * 1024;
type ZlBucket = { cache: string; index: string; limit: number; totalMax: number; storeMax: number; ttlCap: number };

export const PAGE_BUCKET: ZlBucket = { cache: ZL_PAGES, index: ZL_PAGE_INDEX, limit: ZL_PAGE_LIMIT, totalMax: ZL_PAGE_TOTAL_MAX, storeMax: ZL_PAGE_STORE_MAX, ttlCap: 24 * 60 * 60 * 1000 };
export const ASSET_BUCKET: ZlBucket = { cache: ZL_ASSETS, index: ZL_ASSET_INDEX, limit: ZL_ASSET_LIMIT, totalMax: ZL_ASSET_TOTAL_MAX, storeMax: ZL_ASSET_STORE_MAX, ttlCap: 7 * 24 * 60 * 60 * 1000 };

const ZL_CLIENT_SHARE = 4;

function cacheBucketFor(req: Request): ZlBucket {
  return req.mode === "navigate" ? PAGE_BUCKET : ASSET_BUCKET;
}

const openCacheHandles = new WeakMap<CacheStorage, Map<string, Promise<Cache>>>();
export function openCache(name: string): Promise<Cache> {
  let m = openCacheHandles.get(caches);
  if (!m) {
    m = new Map();
    openCacheHandles.set(caches, m);
  }
  let p = m.get(name);
  if (!p) {
    const map = m;
    p = caches.open(name).catch((err) => {
      map.delete(name);
      throw err;
    });
    m.set(name, p);
  }
  return p;
}
const ZL_CACHE_GEN = "zeolite-cache-gen-v1";
const ZL_GEN_KEY = "zl-generation";
export async function syncCacheGeneration(): Promise<void> {
  try {
    const gen = await openCache(ZL_CACHE_GEN);
    const marker = await gen.match(ZL_GEN_KEY);
    if (marker && (await marker.text()) === ZEOLITE_BASE_VERSION) return;
    openCacheHandles.delete(caches);
    await caches.delete(ZL_PAGES);
    await caches.delete(ZL_PAGE_INDEX);
    await caches.delete(ZL_ASSETS);
    await caches.delete(ZL_ASSET_INDEX);
    memoClear();
    bucketUsageIndexes = new WeakMap();
    await gen.put(ZL_GEN_KEY, new Response(ZEOLITE_BASE_VERSION));
  } catch {

  }
}

type PageCacheUsage = { bytes: number; lastUsed: number; client?: string };
const pageCacheUsage = new Map<string, PageCacheUsage>();
let bucketUsageIndexes = new WeakMap<Cache, BucketUsageIndex>();
function bucketIndexFor(cache: Cache): BucketUsageIndex {
  let idx = bucketUsageIndexes.get(cache);
  if (!idx) {
    idx = new BucketUsageIndex();
    bucketUsageIndexes.set(cache, idx);
  }
  return idx;
}
export function pretransformedKey(kind: "js" | "css", base: string, extra = ""): string {
  return pretransformedTag([ZEOLITE_BASE_VERSION, currentPrefix(), kind, base, extra]);
}
let pageCacheReservedBytes = 0;
let pageCacheMutation: Promise<void> = Promise.resolve();

const staleRefreshInFlight = new Map<string, Promise<void>>();

export function cacheTtl(headers: Headers, capMs = 24 * 60 * 60 * 1000): number {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();

  if (/\bno-store\b|\bno-cache\b/.test(cc)) return 0;
  const m = /(?:^|[,\s])max-age=(\d+)/.exec(cc);
  if (m) return Math.min(Number(m[1]) * 1000, capMs);
  return ZL_DEFAULT_TTL;
}

export function staleWhileRevalidateMs(headers: Headers, capMs = 24 * 60 * 60 * 1000): number {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  if (/\bno-store\b|\bno-cache\b|\bmust-revalidate\b/.test(cc)) return 0;
  const m = /(?:^|[,\s])stale-while-revalidate=(\d+)/.exec(cc);
  return m ? Math.min(Number(m[1]) * 1000, capMs) : 0;
}

export function varyFields(headers: Headers): string[] {
  return (headers.get("vary") ?? "")
    .split(",")
    .map((f) => f.trim().toLowerCase())
    .filter((f) => f !== "");
}

export function storeVaryMeta(h: Headers, fields: string[], reqHeaders: Headers): void {
  if (!fields.length) return;
  h.set(ZL_VARY, fields.join(","));
  h.set(ZL_VARY_VALUES, JSON.stringify(fields.map((f) => reqHeaders.get(f))));
}

export function varyMatches(hit: Headers, reqHeaders: Headers): boolean {
  const raw = hit.get(ZL_VARY);
  if (!raw) return true;
  const fields = raw.split(",").map((f) => f.trim().toLowerCase()).filter(Boolean);
  let values: unknown;
  try {
    values = JSON.parse(hit.get(ZL_VARY_VALUES) ?? "");
  } catch {
    return false;
  }
  if (!Array.isArray(values) || values.length !== fields.length) return false;
  return fields.every((f, i) => reqHeaders.get(f) === values[i]);
}

export function cacheStorable(headers: Headers): boolean {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();

  if (/\bno-store\b/.test(cc)) return false;
  if (/\bprivate\b/.test(cc)) return false;

  if (varyFields(headers).includes("*")) return false;
  return true;
}

function storedVaryFields(headers?: Headers): string[] {
  return (headers?.get(ZL_VARY) ?? "").split(",").map((field) => field.trim().toLowerCase()).filter(Boolean);
}

function pageCacheIdentity(req: Request, fields: string[], bk: ZlBucket): string {
  if (fields.length === 0) return bk.cache + "\0" + req.url;
  return JSON.stringify([bk.cache, req.url, fields, fields.map((field) => req.headers.get(field))]);
}

function withPageCacheMutation<T>(work: () => Promise<T>): Promise<T> {
  const next = pageCacheMutation.then(work);
  pageCacheMutation = next.then(() => undefined, () => undefined);
  return next;
}

async function pageCacheIndex(pageCache: Cache, indexName = ZL_PAGE_INDEX): Promise<Cache | null> {
  try {

    if (typeof caches.keys !== "function") return null;
    const index = await openCache(indexName);
    return index === pageCache ? null : index;
  } catch {
    return null;
  }
}

function validPageCacheUsage(value: unknown, storeMax = ZL_PAGE_STORE_MAX): value is PageCacheUsage {
  if (!value || typeof value !== "object") return false;
  const usage = value as { bytes?: unknown; lastUsed?: unknown; client?: unknown };
  return typeof usage.bytes === "number" && Number.isSafeInteger(usage.bytes) &&
    usage.bytes >= 0 && usage.bytes <= storeMax &&
    typeof usage.lastUsed === "number" && Number.isFinite(usage.lastUsed) && usage.lastUsed >= 0 &&
    (usage.client === undefined || typeof usage.client === "string");
}

async function writePageCacheUsage(req: Request, index: Cache | null, fields: string[], usage: PageCacheUsage, bk: ZlBucket): Promise<void> {

  pageCacheUsage.set(pageCacheIdentity(req, fields, bk), usage);
  if (!index) return;
  const headers = new Headers({ "content-type": "application/json" });
  if (fields.length) headers.set("vary", fields.join(", "));
  try {
    await index.put(req, new Response(JSON.stringify(usage), { headers }));
  } catch {

  }
}

async function pageCacheUsageFor(req: Request, cache: Cache, index: Cache | null, bk: ZlBucket, knownEntry?: Response): Promise<{ identity: string; fields: string[]; usage: PageCacheUsage }> {

  const bareIdentity = pageCacheIdentity(req, [], bk);
  const bareMemory = pageCacheUsage.get(bareIdentity);
  if (bareMemory && !knownEntry) {
    return { identity: bareIdentity, fields: [], usage: bareMemory };
  }
  let entry = knownEntry;
  if (!entry) {
    try { entry = await cache.match(req) ?? undefined; } catch {  }
  }
  const fields = (entry?.headers.get(ZL_VARY) ?? "").split(",").map((field) => field.trim().toLowerCase()).filter(Boolean);
  const identity = pageCacheIdentity(req, fields, bk);
  const memory = pageCacheUsage.get(identity);
  if (memory) return { identity, fields, usage: memory };
  if (index) {
    try {
      const metadata = await index.match(req);
      if (metadata) {
        const value: unknown = await metadata.json();
        if (validPageCacheUsage(value, bk.storeMax)) {
          pageCacheUsage.set(identity, value);
          return { identity, fields, usage: value };
        }
      }
    } catch {

    }
  }
  const rawBytes = entry?.headers.get(ZL_PAGE_BYTES) ?? entry?.headers.get("content-length");
  const declared = rawBytes !== null && rawBytes !== undefined && /^\d+$/.test(rawBytes) ? Number(rawBytes) : NaN;
  const cachedAt = Number(entry?.headers.get(ZL_CACHED_AT) ?? 0);
  const usage = {
    bytes: Number.isSafeInteger(declared) && declared >= 0 && declared <= bk.storeMax ? declared : bk.storeMax,
    lastUsed: Number.isFinite(cachedAt) && cachedAt > 0 ? cachedAt : 0,
  };
  await writePageCacheUsage(req, index, fields, usage, bk);
  return { identity, fields, usage };
}

const touchCooldown = new Map<string, number>();
const TOUCH_COOLDOWN_MS = 60_000;
function touchPageCache(req: Request, hit: Response, cache: Cache, bk: ZlBucket): void {
  const key = pageCacheIdentity(req, storedVaryFields(hit.headers), bk);
  const now = Date.now();
  const prev = touchCooldown.get(key);
  if (prev !== undefined && now - prev < TOUCH_COOLDOWN_MS) return;
  if (touchCooldown.has(key)) touchCooldown.delete(key);
  else if (touchCooldown.size >= ASSET_BUCKET.limit) {
    const oldest = touchCooldown.keys().next().value;
    if (oldest !== undefined) touchCooldown.delete(oldest);
  }
  touchCooldown.set(key, now);
  void withPageCacheMutation(async () => {
    const index = await pageCacheIndex(cache, bk.index);
    const old = await pageCacheUsageFor(req, cache, index, bk, hit);
    await writePageCacheUsage(req, index, old.fields, { ...old.usage, lastUsed: now }, bk);
    bucketUsageIndexes.get(cache)?.touch(old.identity, now);
  }).catch(() => {});
}

function disablePageCacheAfterEvictionFailure(): void {
  pageCacheDisabled = true;
  if (pageCacheTrimWarned) return;
  pageCacheTrimWarned = true;
  DIAG.emit({
    category: "STORAGE",
    severity: "warning",
    message: "page cache capacity could not be maintained; storing disabled until the worker restarts",
  });
}

async function deletePageCacheEntry(req: Request, cache: Cache, index: Cache | null, identity: string): Promise<void> {
  await withPageCacheMutation(async () => {
    let removed = false;
    let deleteThrew = false;
    try { removed = await cache.delete(req); } catch { deleteThrew = true; }
    if (deleteThrew || (!removed && await cache.match(req).catch(() => null))) {
      disablePageCacheAfterEvictionFailure();
      return;
    }
    if (index) {
      try {
        const metadata = await index.match(req);
        if (metadata && !(await index.delete(req))) {
          disablePageCacheAfterEvictionFailure();
          return;
        }
      } catch {
        disablePageCacheAfterEvictionFailure();
        return;
      }
    }
    pageCacheUsage.delete(identity);
    bucketUsageIndexes.get(cache)?.delete(identity);
  });
}

async function reservePageCacheSpace(req: Request, cache: Cache, index: Cache | null, fields: string[], bytes: number, bk: ZlBucket, clientId?: string): Promise<boolean> {
  return withPageCacheMutation(async () => {
    if (pageCacheDisabled) return false;
    const bIdx = bucketIndexFor(cache);
    if (!bIdx.isHydrated()) {
      const keys = await cache.keys();
      const rows = await Promise.all(keys.map(async (key) => {
        const info = await pageCacheUsageFor(key, cache, index, bk);
        return { identity: info.identity, key, bytes: info.usage.bytes, lastUsed: info.usage.lastUsed, client: info.usage.client };
      }));
      bIdx.hydrate(rows);
    }
    const identity = pageCacheIdentity(req, fields, bk);
    const victims = bIdx.selectEvictions({
      excludeIdentity: identity,
      incomingBytes: bytes,
      reservedBytes: pageCacheReservedBytes,
      limit: bk.limit,
      totalMax: bk.totalMax,
      clientId,
      clientCap: clientId ? Math.ceil(bk.totalMax / ZL_CLIENT_SHARE) : undefined,
    });
    for (const victim of victims) {
      let removed = false;
      try { removed = await cache.delete(victim.key); } catch {  }
      if (!removed) {
        disablePageCacheAfterEvictionFailure();
        return false;
      }
      if (index) {
        try {
          const metadata = await index.match(victim.key);
          if (metadata && !(await index.delete(victim.key))) {
            disablePageCacheAfterEvictionFailure();
            return false;
          }
        } catch {
          disablePageCacheAfterEvictionFailure();
          return false;
        }
      }
      pageCacheUsage.delete(victim.identity);
      bIdx.delete(victim.identity);
    }
    const replacing = pageCacheUsage.get(identity);
    const projectedCount = bIdx.size() - (replacing ? 1 : 0);
    const projectedTotal = bIdx.bytes() - (replacing ? replacing.bytes : 0) + pageCacheReservedBytes + bytes;
    if (projectedCount + 1 > bk.limit || projectedTotal > bk.totalMax) return false;
    pageCacheReservedBytes += bytes;
    return true;
  });
}

function cacheRefreshSkipsEntry(req: Request, hit: Response): boolean {
  return (
    isWorkerDestination(req.destination) ||
    (JS_TRANSFORM_DESTS.has(req.destination) && isJs(hit, req.destination))
  );
}

function canonicalCacheReq(req: Request, bk: typeof ASSET_BUCKET, targetUrl?: string): Request {
  if (bk !== ASSET_BUCKET || !targetUrl) return req;
  try {
    const u = new URL(targetUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return req;
    return new Request(u.href, { headers: req.headers });
  } catch {
    return req;
  }
}

export async function pageCacheMatch(
  req: Request,
  keepAlive: (p: Promise<unknown>) => void = () => {},
  context: CookieRequestContext = {},
  memoMode = "",
  targetUrl?: string,
): Promise<Response | null> {
  let hit: Response | undefined;
  let cache: Cache;
  const bk = cacheBucketFor(req);
  const keyReq = canonicalCacheReq(req, bk, targetUrl);
  let matchedReq = keyReq;
  try {
    cache = await openCache(bk.cache);
    hit = (await cache.match(keyReq)) ?? undefined;
    if (!hit && keyReq !== req) {
      const legacyHit = await cache.match(req);
      if (legacyHit) {
        hit = legacyHit;
        matchedReq = req;
      }
    }
  } catch {
    cacheReason("match:error");
    return null;
  }
  if (!hit) {
    cacheReason("match:miss");
    return null;
  }

  if (!varyMatches(hit.headers, req.headers)) {
    cacheReason("match:vary");
    return null;
  }
  touchPageCache(matchedReq, hit, cache, bk);
  const at = Number(hit.headers.get(ZL_CACHED_AT) ?? 0);
  const ttl = cacheTtl(hit.headers, bk.ttlCap);

  const cc = (hit.headers.get("cache-control") ?? "").toLowerCase();
  if (/\bno-store\b/.test(cc)) {
    cacheReason("match:no-store");
    return null;
  }
  const rangeHeader = req.headers.get("range");

  if (/\bno-cache\b/.test(cc)) {
    if (rangeHeader) return null;

    if (cacheRefreshSkipsEntry(req, hit)) {
      const index = await pageCacheIndex(cache, bk.index);
      await deletePageCacheEntry(matchedReq, cache, index, pageCacheIdentity(matchedReq, storedVaryFields(hit.headers), bk));
      return null;
    }
    cacheReason("match:revalidated");
    return await revalidateBeforeUse(req, hit, context, targetUrl);
  }
  const swrMs = staleWhileRevalidateMs(hit.headers, bk.ttlCap);
  const ageMs = Date.now() - at;
  if (!ttl && !(swrMs > 0 && ageMs < swrMs)) {
    cacheReason("match:no-ttl");
    return null;
  }
  if (ageMs >= ttl) {
    if (ageMs >= ttl + swrMs) {
      cacheReason("match:expired");
      return null;
    }
    cacheReason("match:stale");

    const refreshKey = JSON.stringify([keyReq.url, context.clientId ?? "", req.credentials, context.initiator ?? ""]);
    let refresh = staleRefreshInFlight.get(refreshKey);
    if (!refresh) {
      refresh = (async () => {
        try {

          const jsServe = cacheRefreshSkipsEntry(req, hit);
          if (jsServe) {
            const index = await pageCacheIndex(cache, bk.index);
            await deletePageCacheEntry(matchedReq, cache, index, pageCacheIdentity(matchedReq, storedVaryFields(hit.headers), bk));
          } else {

            const { resp: fresh, finalUrl: freshUrl } = await cacheRefreshFetch(
              req,
              {
                etag: hit.headers.get("etag"),
                lastModified: hit.headers.get("last-modified"),
              },
              hit.headers.get(ZL_FINAL_URL) ?? targetUrl ?? undefined,
              context,
            );
            if (fresh.status === 304) {
              await bumpStoredEntry(matchedReq, fresh);
            } else if (fresh.ok) {
              await pageCacheStore(req, fresh, false, freshUrl, context.clientId, memoMode, targetUrl);
            }
          }
        } catch {
        }
      })();
      staleRefreshInFlight.set(refreshKey, refresh);

      void refresh.finally(() => staleRefreshInFlight.delete(refreshKey));
    }
    keepAlive(refresh);
  }

  if (rangeHeader) {
    if (isHtml(hit) || isCss(hit) || isJs(hit, req.destination)) {
      cacheReason("match:range-rewritable");
      return null;
    }

    const ifRange = req.headers.get("if-range");
    if (ifRange) {
      const etag = hit.headers.get("etag");
      const lm = hit.headers.get("last-modified");
      if (!ifRangeAccepts(ifRange, etag, lm)) return null;
    }
    return await rangeFromEntry(hit, rangeHeader);
  }
  if (ageMs < ttl && hit.status === 200 && req.destination !== "script" && req.destination !== "style") {
    memoRemember(req, hit, context.clientId, hit.headers.get(ZL_FINAL_URL) ?? targetUrl ?? undefined, memoMode);
  }
  cacheServed();
  return hit;
}

export function ifRangeAccepts(
  ifRange: string,
  etag: string | null,
  lm: string | null,
): boolean {
  const weakReq = ifRange.startsWith("W/");
  const weakStored = !!etag && etag.startsWith("W/");
  return (
    (!!etag && !weakReq && !weakStored && ifRange === etag) ||
    (!!lm && ifRange === lm)
  );
}

export async function rangeFromEntry(hit: Response, rangeHeader: string): Promise<Response | null> {

  if (hit.headers.get("content-encoding")) return null;

  const clRaw = hit.headers.get("content-length") ?? hit.headers.get(ZL_BODY_BYTES);
  const announced = clRaw !== null && /^\d+$/.test(clRaw) ? Number(clRaw) : NaN;
  if (Number.isFinite(announced) && announced > ZL_RANGE_MAX) return null;
  if (Number.isFinite(announced) && announced > 0 && hit.body) {
    const plan = planRange(rangeHeader, announced);
    if (plan.kind === "bypass") return null;
    const headers = stripInternalHeaders(hit.headers);
    if (plan.kind === "unsatisfiable") {
      headers.set("content-range", `bytes */${announced}`);
      headers.delete("content-length");
      return new Response(null, { status: 416, headers });
    }
    const len = plan.end - plan.start + 1;
    headers.set("content-range", `bytes ${plan.start}-${plan.end}/${announced}`);
    headers.set("content-length", String(len));
    headers.set("accept-ranges", "bytes");
    return new Response(streamRangeSlice(hit.body, plan.start, plan.end), { status: 206, headers });
  }
  const body = new Uint8Array(await hit.arrayBuffer());
  if (body.byteLength > ZL_RANGE_MAX) return null;
  const plan = planRange(rangeHeader, body.byteLength);
  if (plan.kind === "bypass") return null;
  const headers = stripInternalHeaders(hit.headers);
  if (plan.kind === "unsatisfiable") {
    headers.set("content-range", `bytes */${body.byteLength}`);

    headers.delete("content-length");
    return new Response(null, { status: 416, headers });
  }
  const slice = new Uint8Array(body.subarray(plan.start, plan.end + 1));
  headers.set("content-range", `bytes ${plan.start}-${plan.end}/${body.byteLength}`);
  headers.set("content-length", String(slice.byteLength));
  headers.set("accept-ranges", "bytes");
  return new Response(slice, { status: 206, headers });
}

let pageCacheTrimWarned = false;
let pageCacheStoreWarned = false;

let pageCacheDisabled = false;

export function requestHasCredentials(req: Request, dest: string, clientId?: string): boolean {
  if (clientId && jarProfileState(clientId) !== "default") return true;
  if (req.headers.has("authorization")) return true;
  if (req.credentials === "omit") return false;
  return !!cookieHeaderFor(dest, { clientId });
}

export function canMatchPublicAsset(req: Request, clientId?: string): boolean {
  if (cacheBucketFor(req) !== ASSET_BUCKET) return false;
  if (clientId && jarProfileState(clientId) !== "default") return false;
  if (req.headers.has("authorization")) return false;
  return true;
}


export function cacheRewriteBase(hit: Response, target: string): string {
  return hit.headers.get(ZL_FINAL_URL) ?? target;
}

export async function pageCacheStore(
  req: Request,
  resp: Response,
  keepView = false,
  finalUrl?: string,
  clientId?: string,
  memoMode = "",
  targetUrl?: string,
): Promise<Response | null> {
  const dropBody = () => {
    if (!keepView) void resp.body?.cancel().catch(() => {});
  };
  if (resp.headers.has("set-cookie") || resp.headers.has("www-authenticate")) {
    dropBody();
    return null;
  }
  const bk = cacheBucketFor(req);
  let reqUrlParsed: URL | null = null;
  let resolvedRouteHref = req.url;
  try {
    reqUrlParsed = new URL(req.url);
    const r0 = decodePath(reqUrlParsed.pathname) || recoverPath(reqUrlParsed.pathname);
    resolvedRouteHref = r0 ? mergeRouteSearch(r0, reqUrlParsed.search) : reqUrlParsed.href;
  } catch {}
  const decodedTarget = finalUrl || targetUrl || (resolvedRouteHref !== req.url ? resolvedRouteHref : undefined);
  const keyReq = canonicalCacheReq(req, bk, decodedTarget);
  // Fires before every eligibility gate below: memory-only and client-scoped.
  memoRemember(req, resp, clientId, decodedTarget, memoMode);

  if (pageCacheDisabled) {
    cacheReason("store:disabled");
    dropBody();
    return null;
  }

  if (resp.status !== 200) {
    cacheReason("store:status:" + resp.status);
    dropBody();
    return null;
  }
  if (!cacheStorable(resp.headers)) {
    cacheReason("store:unstorable");
    dropBody();
    return null;
  }

  const publicAsset =
    canMatchPublicAsset(req, clientId) &&
    /\bpublic\b|\bimmutable\b/i.test(resp.headers.get("cache-control") ?? "") &&
    !/\bcookie\b/i.test(resp.headers.get("vary") ?? "");
  if (!publicAsset && requestHasCredentials(req, decodedTarget ?? resolvedRouteHref, clientId)) {
    cacheReason("store:credentials");
    dropBody();
    return null;
  }
  const lengthHeader = resp.headers.get("content-length");
  const declaredBytes = lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
  if (declaredBytes !== null && declaredBytes > bk.storeMax) {
    cacheReason("store:too-big");
    dropBody();
    return null;
  }
  const reserveBytes = declaredBytes ?? Math.min(bk.storeMax, 256 * 1024);
  let reserved = false;
  let oversized = false;
  try {
    const cache = await openCache(bk.cache);
    const index = await pageCacheIndex(cache, bk.index);
    const storedHeaders = stripHostile(resp.headers);
    applyEngineCors(storedHeaders, self.location.origin, req.credentials);
    mapRefreshHeader(storedHeaders, decodedTarget ?? resolvedRouteHref);
    const fields = varyFields(resp.headers);
    storeVaryMeta(storedHeaders, fields, req.headers);
    if (!(await reservePageCacheSpace(keyReq, cache, index, fields, reserveBytes, bk, clientId))) {
      cacheReason("store:no-space");
      dropBody();
      return null;
    }
    reserved = true;

    const cacheSource = keepView ? resp.clone() : resp;
    let bodyBytes = 0;
    const body = cacheSource.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bodyBytes += chunk.byteLength;
        if (bodyBytes > bk.storeMax || bodyBytes > reserveBytes) {
          oversized = true;
          throw new RangeError("page cache body exceeded its byte budget");
        }
        controller.enqueue(chunk);
      },
    })) ?? null;
    const stored = new Response(body, { status: 200, headers: storedHeaders });
    stored.headers.set(ZL_CACHED_AT, String(Date.now()));
    stored.headers.set(ZL_PAGE_BYTES, String(reserveBytes));
    if (declaredBytes !== null) stored.headers.set(ZL_BODY_BYTES, String(declaredBytes));
    if (finalUrl) stored.headers.set(ZL_FINAL_URL, finalUrl);
    await cache.put(keyReq, stored);
    const nowStored = Date.now();
    await writePageCacheUsage(keyReq, index, fields, { bytes: bodyBytes, lastUsed: nowStored, ...(clientId ? { client: clientId } : {}) }, bk);
    bucketIndexFor(cache).record({ identity: pageCacheIdentity(keyReq, fields, bk), key: keyReq, bytes: bodyBytes, lastUsed: nowStored, ...(clientId ? { client: clientId } : {}) });

    return keepView
      ? new Response(resp.body, { status: 200, headers: stripInternalHeaders(storedHeaders) })
      : new Response(null, { status: 200, headers: stripInternalHeaders(storedHeaders) });
  } catch {
    if (oversized) {
      cacheReason("store:oversized");
      return null;
    }
    if (!pageCacheStoreWarned) {
      pageCacheStoreWarned = true;
      DIAG.emit({
        category: "STORAGE",
        severity: "warning",
        message: "page cache store failed (storage full or unavailable); caching skipped",
      });
    }
    return null;
  } finally {
    if (reserved) pageCacheReservedBytes = Math.max(0, pageCacheReservedBytes - reserveBytes);
  }
}

export function surfaceNotModified(h: Headers): Response {

  const out = stripInternalHeaders(h);
  out.set("x-zl-not-modified", "1");
  return new Response(null, { status: 200, headers: out });
}







export async function pageCacheClear(): Promise<void> {
  cacheReasonsClear();
  memoClear();
  try {
    await discardLegacyPageCache();

    await withPageCacheMutation(async () => {
      for (const bk of [PAGE_BUCKET, ASSET_BUCKET]) {
        const cache = await openCache(bk.cache);
        const index = await pageCacheIndex(cache, bk.index);
        for (const k of await cache.keys()) await cache.delete(k);
        if (index) for (const k of await index.keys()) await index.delete(k);
      }
      pageCacheUsage.clear();
      bucketUsageIndexes = new WeakMap();
    });
  } catch {
  }
}

async function cacheRefreshFetch(
  req: Request,
  validators?: { etag?: string | null; lastModified?: string | null },
  destOverride?: string,
  context: CookieRequestContext = {},
): Promise<{ resp: Response; finalUrl: string }> {

  const u = new URL(req.url);
  let route = decodePath(u.pathname);

  if (!route) route = recoverPath(u.pathname);
  let dest = destOverride ?? (route ? mergeRouteSearch(route, u.search) : u.href);
  let finalUrl = dest;
  const policy = await loadPolicy();
  const traceId = DIAG.trace(context.clientId);
  const rtype = classifyRtype(reqDest(req), "").toLowerCase() as ResourceType;
  const eligible = (target: string) => {
    if (req.credentials === "omit") return false;
    if (req.credentials === "include" || !context.initiator) return true;
    try { return new URL(target).origin === new URL(context.initiator).origin; }
    catch { return false; }
  };

  for (let hop = 0; ; hop++) {
    const headers = new Headers();

    const jarCookie = eligible(dest) ? cookieHeaderFor(dest, context) : null;
    if (jarCookie) headers.set("cookie", jarCookie);

    if (hop === 0) {
      if (validators?.etag) headers.set("if-none-match", validators.etag);
      if (validators?.lastModified) headers.set("if-modified-since", validators.lastModified);
    }
    const resp = await upstreamFetch(dest, { method: "GET", headers, signal: req.signal }, policy, rtype, traceId);
    if (eligible(dest)) {
      const admitted = applySetCookie(dest, jarHeaders(resp), context.clientId, traceId);
      if (admitted.some(r => r.stored || r.deleted)) {
        void pushDocCookieView(context.clientId ?? "");
        await flushJarPersist();
      }
    }
    const loc = resp.headers.get("location");
    if (REDIRECT_STATUSES.has(resp.status) && loc && hop < 5) {

      if (resp.body) void resp.body.cancel().catch(() => {});

      let next: string;
      try {
        next = destUpgraded(new URL(loc, dest).href);
      } catch {
        return { resp, finalUrl };
      }
      const hopRule = applyRules(await loadRules(), next, classifyRtype(reqDest(req), "").toLowerCase() as ResourceType);
      if (siteDisabled(next) || hopRule.action === "block") {
        throw new Error("cache refresh stopped by a block rule on a redirect hop");
      }
      finalUrl = next;
      dest = finalUrl;
      continue;
    }
    return { resp, finalUrl };
  }
}

async function bumpStoredEntry(req: Request, notModified: Response): Promise<void> {
  await withPageCacheMutation(async () => {
    try {
      const cache = await openCache(cacheBucketFor(req).cache);
      const cur = await cache.match(req);
      if (!cur) return;
      const h = new Headers(cur.headers);
      for (const name of ["etag", "last-modified", "cache-control", "expires", "vary"]) {
        const val = notModified.headers.get(name);
        if (val) h.set(name, val);
      }
      h.set(ZL_CACHED_AT, String(Date.now()));
      await cache.put(req, new Response(cur.body, { status: 200, headers: h }));
    } catch {

    }
  });
}

async function revalidateBeforeUse(req: Request, hit: Response, context: CookieRequestContext, targetUrl?: string): Promise<Response | null> {
  try {

    const { resp: probe, finalUrl: probeUrl } = await cacheRefreshFetch(
      req,
      {
        etag: hit.headers.get("etag"),
        lastModified: hit.headers.get("last-modified"),
      },
      hit.headers.get(ZL_FINAL_URL) ?? targetUrl ?? undefined,
      context,
    );
    if (probe.status === 304) {
      await bumpStoredEntry(canonicalCacheReq(req, cacheBucketFor(req), targetUrl), probe);
      return hit;
    }
    if (probe.ok) return (await pageCacheStore(req, probe, true, probeUrl, context.clientId, "", targetUrl)) ?? probe;
    return null;
  } catch {
    return null;
  }
}


