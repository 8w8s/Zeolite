type RequestType =
  | "beacon"
  | "csp_report"
  | "document"
  | "eventsource"
  | "font"
  | "image"
  | "imageset"
  | "main_frame"
  | "manifest"
  | "media"
  | "object"
  | "other"
  | "ping"
  | "script"
  | "stylesheet"
  | "sub_frame"
  | "websocket"
  | "xmlhttprequest";
import type { ResourceType } from "./rules";
import { initAdblockWasm, type AdblockWasmGlue, type WasmAdblockLike } from "./adblockwasm";
import { DIAG } from "./diag";
import { loadInflight } from "./loadstate";
import { activeStreams, firstStreamSettled } from "./streams-alive";

const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const MIN_NETWORK_FILTERS = 1000;
const RETRY_AFTER_MS = 60 * 1000;

const RETRY_CAP_MS = 15 * 60 * 1000;
let retryDelay = RETRY_AFTER_MS;

declare const __ZL_LISTS_ORIGIN__: string;
const LISTS_ORIGIN = __ZL_LISTS_ORIGIN__;
const LISTS_PATH = "/ghostery/adblocker/master/packages/adblocker/assets/";
const DECISION_CACHE_MAX = 1024;
const decisionCache = new Map<string, GhosteryDecision | null>();
let decisionCacheEngine: WasmAdblockLike | null = null;

export const WASM_LIST_URLS: readonly string[] = [
  LISTS_ORIGIN + LISTS_PATH + "easylist/easylist.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/badware.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2020.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2021.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2022.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2023.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters-2024.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/filters.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/quick-fixes.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/resource-abuse.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/unbreak.txt",
  LISTS_ORIGIN + LISTS_PATH + "easylist/easyprivacy.txt",
  LISTS_ORIGIN + LISTS_PATH + "ublock-origin/privacy.txt",
];

let fetchLists: typeof fetch | null = null;

let wasmEngine: WasmAdblockLike | null = null;
let wasmDead = false;
let loading: Promise<void> | null = null;
let retryAt = 0;
let refreshAt = 0

let notLoadedReported = false;

export interface GhosteryRedirect {
  body: string;
  contentType: string;
}

interface GhosteryDecision {
  host: string;
  redirect?: GhosteryRedirect;
}

export function requestType(type: ResourceType, destination?: string): RequestType {
  if (destination === "iframe" || destination === "frame") return "sub_frame";
  if (destination === "document") return "document";
  if (destination === "object") return "object";
  if (destination === "audio" || destination === "video") return "media";
  switch (type) {
    case "document":
      return "document";
    case "script":
    case "worker":
    case "wasm":
      return "script";
    case "style":
      return "stylesheet";
    case "image":
      return "image";
    case "font":
      return "font";
    case "media":
      return "media";
    case "websocket":
      return "websocket";
    case "fetch":
      return "xmlhttprequest";
    case "eventsource":
      return "eventsource";
    case "manifest":
      return "manifest";
    default:
      return "other";
  }
}

const LIST_CACHE = "zeolite-ghostery-v1";
const LIST_CACHE_KEY = "https://zeolite.invalid/ghostery-lists-v1";

async function fetchListsText(url: string): Promise<string> {
  const response = await fetchLists!(url);
  return response.text();
}

async function readCachedLists(force: boolean): Promise<string[] | null> {
  if (force || typeof caches === "undefined") return null;
  try {
    const cache = await caches.open(LIST_CACHE);
    const hit = await cache.match(LIST_CACHE_KEY);
    if (!hit) return null;
    const data = (await hit.json()) as { at?: number; lists?: unknown };
    if (
      typeof data.at !== "number" ||
      Date.now() - data.at >= REFRESH_AFTER_MS ||
      !Array.isArray(data.lists) ||
      data.lists.length !== WASM_LIST_URLS.length
    ) {
      return null;
    }
    return data.lists as string[];
  } catch {
    return null;
  }
}

function writeCachedLists(lists: string[]): void {
  if (typeof caches === "undefined") return;
  void caches
    .open(LIST_CACHE)
    .then((c) =>
      c.put(
        LIST_CACHE_KEY,
        new Response(JSON.stringify({ at: Date.now(), lists }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    )
    .catch(() => {});
}

async function loadEngine(force = false): Promise<void> {
  if (loading || !fetchLists || (wasmEngine && !force) || Date.now() < retryAt) {
    return loading ?? Promise.resolve();
  }
  loading = (async () => {
    try {
      let installed = false;

      if (!wasmDead) {
        let glue: AdblockWasmGlue | undefined;
        const cachedPromise = readCachedLists(force);
        try {
          glue = await initAdblockWasm();
        } catch (err) {
          wasmDead = true;
          DIAG.emit({
            requestId: DIAG.trace(),
            category: "TRANSPORT",
            cause: "proxy",
            severity: "info",
            stage: "UPSTREAM_RESPONSE",
            message:
              "adblock wasm arm unavailable (" +
              (err instanceof Error ? err.message : String(err)) +
              "); the TS matcher stays authoritative",
          });
        }
        if (glue) {
          try {
            const cached = await cachedPromise;
            const lists = cached ?? (await Promise.all(WASM_LIST_URLS.map(fetchListsText)));
            const fresh = new glue.WasmAdblock(JSON.stringify(lists));
            const rules = fresh.input_rules();

            if (rules < MIN_NETWORK_FILTERS || !fresh.canary_blocks()) {
              DIAG.emit({
                requestId: DIAG.trace(),
                category: "TRANSPORT",
                cause: "proxy",
                severity: "warning",
                stage: "UPSTREAM_RESPONSE",
                message:
                  "adblock wasm engine parsed " + rules + " input rules from the filter lists (canary " +
                  (fresh.canary_blocks() ? "blocked" : "not blocked") +
                  "); empty or partial matcher, falling back to the TS matcher",
              });
            } else {
              wasmEngine = fresh;
              installed = true;
              if (!cached) writeCachedLists(lists);
            }
          } catch (err) {
            DIAG.emit({
              requestId: DIAG.trace(),
              category: "TRANSPORT",
              cause: "proxy",
              severity: "warning",
              stage: "UPSTREAM_RESPONSE",
              message:
                "adblock wasm arm failed to build (" +
                (err instanceof Error ? err.message : String(err)) +
                "); falling back to the TS matcher",
            });
          }
        }
      }
      if (!installed) {
        retryAt = Date.now() + retryDelay;
        refreshAt = retryAt;
        retryDelay = Math.min(retryDelay * 4, RETRY_CAP_MS);
        return;
      }
      retryAt = 0;
      retryDelay = RETRY_AFTER_MS;
      refreshAt = Date.now() + REFRESH_AFTER_MS;
    } catch (err) {

      retryAt = Date.now() + retryDelay;
      refreshAt = retryAt;
      retryDelay = Math.min(retryDelay * 4, RETRY_CAP_MS);
      DIAG.emit({
        requestId: DIAG.trace(),
        category: "TRANSPORT",
        cause: "proxy",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        message:
          "ghostery filter-list load failed: " +
          (err instanceof Error ? err.message : String(err)) +
          "; local rules stay active",
      });
    } finally {
      loading = null;
    }
  })();
  return loading;
}

const KICK_IDLE_POLL_MS = 250;
let kickTimer: ReturnType<typeof setTimeout> | null = null;

function kickListLoad(force = false): void {
  if (kickTimer !== null) return;
  let quiet = 0;
  const poll = () => {
    kickTimer = null;
    if (loading || !fetchLists || (wasmEngine && !force) || Date.now() < retryAt) return;
    if (!firstStreamSettled() || loadInflight() > 0 || activeStreams() > 0) {
      quiet = 0;
      kickTimer = setTimeout(poll, KICK_IDLE_POLL_MS);
      return;
    }

    quiet += 1;
    if (quiet < 2) {
      kickTimer = setTimeout(poll, KICK_IDLE_POLL_MS);
      return;
    }
    void loadEngine(force);
  };
  kickTimer = setTimeout(poll, 0);
}

export function configureGhostery(fetcher: typeof fetch): void {
  fetchLists = async (input, init) => {
    const request = typeof Request !== "undefined" && input instanceof Request ? input : null;
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TypeError("invalid ghostery list URL");
  }
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (
      url.origin !== LISTS_ORIGIN ||
      url.username ||
      url.password ||

      url.port !== new URL(LISTS_ORIGIN).port ||
      !url.pathname.startsWith(LISTS_PATH) ||
      url.search ||
      url.hash ||
      method !== "GET"
    ) {
      throw new TypeError("Ghostery requested an unexpected filter-list URL");
    }
    const response = await fetcher(url.href, { ...init, method: "GET", redirect: "manual" });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Ghostery filter-list request did not return a success status");
    }
    return response;
  };
}

export function ghosteryListFetcher(): typeof fetch {
  if (!fetchLists) throw new Error("configureGhostery has not run");
  return fetchLists;
}

export function ghosteryLoadInProgress(): Promise<void> | null {
  return loading;
}

export function wasmAdblockEngine(): WasmAdblockLike | null {
  return wasmEngine;
}

function dataUrlRedirect(dataUrl: string): GhosteryRedirect | null {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 6) return null;
  const parts = dataUrl.slice(5, comma).split(";");
  const payload = dataUrl.slice(comma + 1);
  try {
    const body = parts.includes("base64")
      ? atob(payload)
      : decodeURIComponent(payload);
    return { body, contentType: parts[0] || "text/plain" };
  } catch {
    return null;
  }
}

export function ghosteryBlock(
  url: string,
  type: ResourceType,
  sourceUrl?: string,
  destination?: string,
): GhosteryDecision | null {
  if (!wasmEngine) {

    if (!notLoadedReported) {
      notLoadedReported = true;
      DIAG.emit({
        category: "TRANSPORT",
        cause: "proxy",
        severity: "info",
        stage: "UPSTREAM_REQUEST",
        message: "ghostery filter lists not loaded; adblock matching disabled until a list load succeeds",
        url,
      });
    }
    kickListLoad();
    return null;
  }
  if (Date.now() >= refreshAt) kickListLoad(true);
  if (wasmEngine) {

    if (decisionCacheEngine !== wasmEngine) {
      decisionCache.clear();
      decisionCacheEngine = wasmEngine;
    }
    const reqType = requestType(type, destination);
    const cacheKey = `${sourceUrl ?? ""}\0${reqType}\0${url}`;
    const cached = decisionCache.get(cacheKey);
    if (cached !== undefined) return cached;
    try {
      const raw = wasmEngine.check_network(url, sourceUrl ?? "", reqType, "get");
      let decision: GhosteryDecision | null = null;
      let matched = raw != null;
      if (matched && raw != null) {
        let redirectUrl: string | null = null;
        if (raw.startsWith("{")) {
          const dec = JSON.parse(raw) as { matched?: boolean; redirect?: string | null };
          if (dec.matched) redirectUrl = dec.redirect ?? null;
          else matched = false;
        } else if (raw.length > 0) {
          redirectUrl = raw;
        }
        if (matched) {
          const redirect = redirectUrl ? dataUrlRedirect(redirectUrl) : null;
          let host = "adblock wasm filter";
          try {
            host = new URL(url).hostname || host;
          } catch {
          }
          decision = { host, ...(redirect ? { redirect } : {}) };
        }
      }
      if (decisionCache.size >= DECISION_CACHE_MAX) {
        const oldest = decisionCache.keys().next();
        if (!oldest.done) decisionCache.delete(oldest.value);
      }
      decisionCache.set(cacheKey, decision);
      return decision;
    } catch {
      return null;
    }
  }

  return null;
}
