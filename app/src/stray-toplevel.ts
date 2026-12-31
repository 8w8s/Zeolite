import { engineOwnedPath, legacyRouteShaped, NAVSET_PATH, queryHandleToken, referrerDest } from "./codec";
import { isProxiedClientId } from "./cpgate";
import { DIAG } from "./diag";
import { raceBoot } from "./lifecycle";
import { navHitSync, navRootHitAllowed } from "./navstore";
import { netLogPush } from "./netlog";
import { classifyRtype, reqDest } from "./request";
import { pageClientOf, rootedPageGrant } from "./extensions";
import { embedderGateActive, embedderRegistered, embedderRestoreDone, ensureSplitConfigSeededDeep, getEmbedderOrigin, realmOriginFor, setEmbedderOrigin, VCTX } from "./swstate";
import { contextOf, unambiguousWindowContext } from "./vctx";

declare const self: ServiceWorkerGlobalScope;

const STRAY_LOOKUP_BUDGET_MS = 1_500;

let strayEmbedderWaitMs = 15_000;

export function strayEmbedderWaitForTests(ms: number): void {
  strayEmbedderWaitMs = ms;
}

let strayAskBudgetMs = 8_000;

let strayAskPollMs = 400;

export function strayAskWaitForTests(ms: number): void {
  strayAskBudgetMs = ms;
}

export function strayAskPollForTests(ms: number): void {
  strayAskPollMs = ms;
}

const bounceClients = new Set<string>();
const BOUNCE_CLIENTS_CAP = 128;

function noteBounceClient(clientId: string): void {
  if (!clientId) return;
  bounceClients.add(clientId);
  if (bounceClients.size > BOUNCE_CLIENTS_CAP) {
    for (const k of bounceClients.keys()) {
      bounceClients.delete(k);
      break;
    }
  }
}

export function isStrayTopLevelLoad(
  method: string,
  mode: string,
  destination: string,
  pathname: string,
  search: string,
  scopeRoot: string,
): boolean {
  if (method !== "GET") return false;
  if (mode !== "navigate") return false;
  if (destination !== "document") return false;
  if (pathname === scopeRoot || pathname === "/index.html" || pathname === "/guest-host.html") return false;
  if (queryHandleToken(search) !== null) return false;
  if (legacyRouteShaped(pathname)) return false;

  if (engineOwnedPath(pathname)) return false;
  if (pathname.startsWith("/.within.website/")) return false;
  return true;
}

// Bypass outer Anubis gate for unproxied clients
export function isOuterAnubisPath(e: FetchEvent, url: URL): boolean {
  if (url.origin !== self.location.origin) return false;
  if (!url.pathname.startsWith("/.within.website/")) return false;
  const cid = e.clientId;
  if (cid && (contextOf(VCTX, cid)?.currentUrl || isProxiedClientId(cid))) return false;
  if (attributedNavRecord(e, url)) return false;
  if (e.request.referrer && referrerDest(e.request.referrer, url.pathname + url.search)) return false;
  return true;
}

function initiatorIsNestedPane(e: FetchEvent): boolean {
  const cid = e.clientId;
  if (!cid) return false;
  return contextOf(VCTX, cid)?.subframe === true;
}

export async function strayTopLevelLoadIsBreakout(e: FetchEvent): Promise<boolean> {
  const cid = e.clientId;
  if (cid) {
    try {
      const c = (await raceBoot(self.clients.get(cid), "stray initiator lookup", STRAY_LOOKUP_BUDGET_MS)) as {
        type?: string;
      } | null | undefined;
      if (!!c && c.type === "window") {

        if (!contextOf(VCTX, cid)?.currentUrl && !isProxiedClientId(cid) && !realmOriginFor(cid)) {

          return (await ensureSplitConfigSeededDeep()) !== "standalone";
        }
      }
    } catch {

    }
  }
  if (await bootPageClientLive()) return true;

  return (await ensureSplitConfigSeededDeep()) !== "standalone";
}

async function bootPageClientLive(): Promise<boolean> {
  try {
    const deadline = Date.now() + STRAY_LOOKUP_BUDGET_MS;
    for (let pass = 0; pass < 3; pass++) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const wins = (await raceBoot(
        self.clients.matchAll({ includeUncontrolled: true, type: "window" }),
        "stray boot page scan",
        left,
      )) as { type?: string; url?: string }[] | null | undefined;
      for (const c of wins ?? []) {
        try {
          if (c.type !== "window") continue;
          if (new URL(c.url ?? "", self.location.origin).pathname !== "/zlsw-register") continue;
          return true;
        } catch {
        }
      }
      if (pass < 2) await new Promise((r2) => setTimeout(r2, 25));
    }
    return false;
  } catch {
    return false;
  }
}

export function mayRecaptureStrayTopLevelDeep(e: FetchEvent): boolean {
  if (embedderGateActive()) return false;
  if (e.request.mode !== "navigate" || e.request.destination !== "document") return false;
  let url: URL;
  try {
    url = new URL(e.request.url);
  } catch {
    return false;
  }
  if (url.origin !== self.location.origin) return false;
  if (rootedPageGrant(e.request, url, e.clientId || undefined) !== null) return false;
  if (e.clientId && pageClientOf(e.clientId) !== null) return false;
  return true;
}

function cleanRootDocument(e: FetchEvent, url: URL): boolean {
  if (
    e.request.method !== "GET" ||
    e.request.mode !== "navigate" ||
    reqDest(e.request) !== "document" ||
    url.origin !== self.location.origin
  ) return false;
  try {
    const scopeRoot = new URL(self.registration.scope).pathname;
    return url.pathname === scopeRoot || url.pathname === "/index.html";
  } catch {
    return false;
  }
}

function attributedNavRecord(e: FetchEvent, url: URL): boolean {
  const resHit = e.resultingClientId ? navHitSync(e.resultingClientId, url) : null;
  const hit = resHit?.own ? resHit : navHitSync(e.clientId || e.resultingClientId || "", url);
  if (!hit) return false;
  if (!cleanRootDocument(e, url)) return true;
  const replaces = (e as FetchEvent & { replacesClientId?: string }).replacesClientId || "";
  return navRootHitAllowed(hit, e.clientId || "", e.resultingClientId || "", replaces);
}

function strayTopLevelAttributed(e: FetchEvent, url: URL): boolean {
  if (embedderGateActive()) return false;
  const cid = e.clientId;
  if (cid && !initiatorIsNestedPane(e) && (contextOf(VCTX, cid)?.currentUrl || isProxiedClientId(cid))) return true;

  if (attributedNavRecord(e, url)) return true;

  if (cid && !initiatorIsNestedPane(e) && e.request.referrer && referrerDest(e.request.referrer, url.pathname + url.search)) return true;
  return false;
}


export function mintedTopLevelNav(e: FetchEvent, url: URL): boolean {
  if (e.request.mode !== "navigate" || e.request.destination !== "document") return false;
  if (url.pathname === NAVSET_PATH) return true;
  return attributedNavRecord(e, url);
}

export function shouldRecaptureStrayTopLevel(e: FetchEvent): boolean {
  if (e.request.mode !== "navigate" || e.request.destination !== "document") return false;
  let url: URL;
  try {
    url = new URL(e.request.url);
  } catch {
    return false;
  }
  if (url.origin !== self.location.origin) return false;
  if (rootedPageGrant(e.request, url, e.clientId || undefined) !== null) return false;
  if (e.clientId && pageClientOf(e.clientId) !== null) return false;
  const scopeRoot = new URL(self.registration.scope).pathname;
  
  const minted = mintedTopLevelNav(e, url);

  if (embedderGateActive()) {

    let cross = false;
    let pending = false;
    try {
      const emb = getEmbedderOrigin();
      if (emb === "") {
        pending = true;
      } else {
        cross = new URL(emb).origin !== self.location.origin;
      }
    } catch {
      pending = true;
    }

    const inspectorHostPage = url.pathname === "/zlsw/devtools.html" || url.pathname === "/devtools.html";
    
    if (!inspectorHostPage && !minted && (cross || pending) && e.request.mode === "navigate" && e.request.destination === "document") return true;
  }

  if (
    !embedderGateActive() &&
    e.clientId &&
    bounceClients.has(e.clientId) &&
    e.request.mode === "navigate" &&
    e.request.destination === "document" &&
    (url.pathname === scopeRoot || url.pathname === "/index.html" || url.pathname === "/guest-host.html")
  ) return true;

  if (
    !embedderGateActive() &&
    e.request.mode === "navigate" &&
    e.request.destination === "document" &&
    (url.pathname === scopeRoot || url.pathname === "/index.html" || url.pathname === "/guest-host.html") &&
    ((!e.clientId && !!e.request.referrer && referrerDest(e.request.referrer, url.pathname + url.search)) ||
      initiatorIsNestedPane(e))
  ) return true;
  if (isStrayTopLevelLoad(e.request.method, e.request.mode, e.request.destination, url.pathname, url.search, scopeRoot)) {
    if (minted || strayTopLevelAttributed(e, url)) return false;
    return true;
  }
  return false;
}

function strayRecoverBase(url: URL): string | null {
  const wctx = unambiguousWindowContext(VCTX);
  if (wctx && wctx.currentUrl) return wctx.currentUrl;
  return null;
}

async function askBootPageEmbedder(): Promise<string | null> {
  try {

    const deadline = Date.now() + strayAskBudgetMs;
    while (Date.now() < deadline) {
      const remain = deadline - Date.now();
      const wins = await raceBoot(
        self.clients.matchAll({ includeUncontrolled: true, type: "window" }),
        "boot page scan",
        remain,
      );
      for (const c of wins ?? []) {
        try {
          if (c.type !== "window") continue;
          if (new URL(c.url, self.location.origin).pathname !== "/zlsw-register") continue;
          const left = deadline - Date.now();
          if (left <= 0) break;
          const ch = new MessageChannel();
          const reply = new Promise<string | null>((resolve) => {
            let settled = false;
            const finish = (val: string | null) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              try { ch.port1.close(); } catch {}
              try { ch.port2.close(); } catch {}
              resolve(val);
            };
            ch.port1.onmessage = (ev: MessageEvent) => {
              try {
                const d = ev.data as { ok?: boolean; origin?: unknown };
                finish(d && d.ok === true && typeof d.origin === "string" ? d.origin : null);
              } catch {
                finish(null);
              }
            };
            const timer = setTimeout(() => finish(null), left);
          });
          c.postMessage({ type: "zl:askEmbedder" }, [ch.port2]);
          const o = await raceBoot(reply, "boot page embedder ask", left).catch(() => null);
          if (!o || !/^https:\/\/[^/]+$/.test(o)) continue;
          if (new URL(o).origin === self.location.origin) continue;
          return o;
        } catch {
        }
      }
      const wait = Math.min(strayAskPollMs, Math.max(0, deadline - Date.now()));
      await new Promise((r2) => setTimeout(r2, wait));
    }
    return null;
  } catch {
    return null;
  }
}

export async function learnEmbedderFromBootPage(): Promise<string | null> {
  const known = getEmbedderOrigin();
  if (known) return known;

  await ensureSplitConfigSeededDeep();
  const seeded = getEmbedderOrigin();
  if (seeded) return seeded;
  const asked = await askBootPageEmbedder();
  if (asked) {
    setEmbedderOrigin(asked);
    return getEmbedderOrigin();
  }
  return null;
}

const ZL_ROOT_BOUNCE_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Returning to the app</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0d10;color:#d7dce2;font:15px/1.5 system-ui,sans-serif">Returning to the app&hellip;<script>
(async () => {
  const ask = () => new Promise((res) => {
    try {
      const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (!sw) { res(null); return; }
      const ch = new MessageChannel();
      const to = setTimeout(() => res(null), 3000);
      ch.port1.onmessage = (ev) => { clearTimeout(to); res(ev.data); };
      sw.postMessage({ type: "zl:getEmbedder" }, [ch.port2]);
    } catch { res(null); }
  });
  /* Fire-and-forget: the worker side runs the bounded boot-page ask
     and registers the reply durably; the cheap poll above picks the
     origin up as soon as it lands. */
  const learn = () => new Promise((res) => {
    try {
      const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (!sw) { res(null); return; }
      const ch = new MessageChannel();
      const to = setTimeout(() => res(null), 3000);
      ch.port1.onmessage = (ev) => { clearTimeout(to); res(ev.data && typeof ev.data.origin === "string" ? ev.data.origin : null); };
      sw.postMessage({ type: "zl:learnEmbedder" }, [ch.port2]);
    } catch { res(null); }
  });
  const t0 = Date.now();
  let lastLearn = 0;
  let lastBack = 0;
  for (;;) {
    const r = await ask();
    const o = r && typeof r.origin === "string" ? r.origin : "";
    if (o.indexOf("https://") === 0) {
      try { if (new URL(o).origin !== location.origin) { location.replace(new URL("/", o).href); return; } } catch {}
    }
    const now = Date.now();
    if (now - lastLearn > 5000) {
      lastLearn = now;
      /* Use the learn reply to leave on the same tick. */
      const learned = await learn();
      if (learned && learned.indexOf("https://") === 0) {
        try { if (new URL(learned).origin !== location.origin) { location.replace(new URL("/", learned).href); return; } } catch {}
      }
    }
    /* The honest exit when no embedder can ever be learned (a
       single-tab session whose boot page died with the shell tab):
       the user came from somewhere - the shell tab - so return them
       there. A no-op when there is no previous entry (a popup), and
       the poll keeps running either way. NEVER reload: a reload of
       this page is a root load from a context-less client and the
       engine served it as the shell at the content root (the tenth
       live escape). */
    if (now - t0 > 15000 && now - lastBack > 15000) { lastBack = now; try { history.back(); } catch {} }
    await new Promise((r2) => setTimeout(r2, 500));
  }
})();
</script>`;

export async function recaptureStrayTopLevel(e: FetchEvent): Promise<Response> {
  const url = new URL(e.request.url);
  const scopeRoot = new URL(self.registration.scope).pathname;
  const stid = DIAG.trace(e.resultingClientId || e.clientId);
  let strayDest = url.href;
  const base = strayRecoverBase(url);
  if (base) {
    try {
      const d = new URL(url.pathname + url.search, base).href;
      if (/^https?:$/i.test(new URL(d).protocol)) strayDest = d;
    } catch {
    }
  }

  let shellWin = null as null | Awaited<ReturnType<typeof self.clients.get>>;
  const replacesRaw = (e as FetchEvent & { replacesClientId?: string }).replacesClientId;
  const isShellUrl = (raw: string): boolean => {
    try {
      const cu = new URL(raw, self.location.origin);
      return cu.origin === self.location.origin && (cu.pathname === scopeRoot || cu.pathname === "/index.html");
    } catch {
      return false;
    }
  };
  if (typeof replacesRaw === "string" && replacesRaw !== "") {
    try {
      const c = await raceBoot(self.clients.get(replacesRaw), "stray shell lookup", STRAY_LOOKUP_BUDGET_MS);
      if (c && c.type === "window" && c.url && isShellUrl(c.url)) shellWin = c;
    } catch {
    }
  }
  if (!shellWin) {
    try {
      const wins = await raceBoot(self.clients.matchAll({ includeUncontrolled: true, type: "window" }), "stray shell scan", STRAY_LOOKUP_BUDGET_MS);
      for (const c of wins ?? []) {
        if (c.type === "window" && c.url && isShellUrl(c.url)) {
          shellWin = c;
          break;
        }
      }
    } catch {
    }
  }

  await raceBoot(embedderRestoreDone(), "embedder restore", STRAY_LOOKUP_BUDGET_MS).catch(() => {
  });
  let emb = getEmbedderOrigin();

  let foldSource = emb ? "embedderstore" : "";
  if (!emb) {

    await ensureSplitConfigSeededDeep();
    emb = getEmbedderOrigin();
    if (emb) foldSource = "split-config";
  }
  if (!emb && !e.clientId) {

    await raceBoot(embedderRegistered(), "embedder registration", strayEmbedderWaitMs).catch(() => {

    });
    emb = getEmbedderOrigin();
    if (emb) foldSource = "registration";
  }
  if (!emb) {

    const asked = await askBootPageEmbedder();
    if (asked) {
      setEmbedderOrigin(asked);
      emb = getEmbedderOrigin();
      if (emb) foldSource = "boot-page";
    }
  }

  if (!emb) {
    emb = getEmbedderOrigin();
    if (emb) foldSource = "registration";
  }
  if (!foldSource) foldSource = "none";

  const rootStray = url.pathname === scopeRoot || url.pathname === "/index.html" || url.pathname === "/guest-host.html";
  if (rootStray && !emb && !embedderGateActive()) {

    noteBounceClient(e.resultingClientId || "");
    netLogPush({
      method: e.request.method,
      traceId: stid,
      path: url.pathname + url.search,
      dest: strayDest,
      status: 200,
      rtype: classifyRtype(reqDest(e.request), ""),
      ms: 0,
      bytes: ZL_ROOT_BOUNCE_HTML.length,
      verdict: "escape: root-path stray held on a self-healing bounce page until the embedder origin is known",
      transport: "engine",
      detail: { internalUrl: "self-healing bounce page", ttfb: 0, foldSource },
    });
    return new Response(ZL_ROOT_BOUNCE_HTML, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  let foldTarget = scopeRoot;
  if (emb) {
    try {
      const eo = new URL(emb);
      if (eo.origin !== self.location.origin) foldTarget = new URL(scopeRoot, eo).href;
    } catch {
    }
  }
  netLogPush({
    method: e.request.method,
    traceId: stid,
    path: url.pathname + url.search,
    dest: strayDest,
    status: 302,
    rtype: classifyRtype(reqDest(e.request), ""),
    ms: 0,
    bytes: 0,
    verdict: "escape: stray top-level content URL recaptured, folded to the shell root",
    transport: "engine",
    detail: { internalUrl: foldTarget, ttfb: 0, foldSource },
  });
  DIAG.emit({
    traceId: stid,
    requestId: stid,
    category: "SERVICE_WORKER",
    severity: "info",
    stage: "REQUEST_INTERCEPTED",
    message: "stray top-level content URL recaptured as a tab and folded to the shell root (fold source: " + foldSource + ")",
    url: strayDest,
  });

  if (shellWin && !engineOwnedPath(url.pathname)) shellWin.postMessage({ zl: "zlescape", data: { dest: strayDest } });
  return new Response(null, { status: 302, headers: { location: foldTarget } });
}
