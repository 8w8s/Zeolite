/// <reference lib="webworker" />
import { initCookiesWasm, jarLoad } from "./cookies";

import { DL } from "./downloads";

import { stampNetGeneration } from "./netlog";
import { epoxyVoiceDefaultForUserAgent, initTransport, setEpoxyIdentityVoice, setEpoxyUserAgent, wispTransport } from "./transport";
import { configureGhostery } from "./ghostery";

import { initTransform, prewarmRewriter } from "./transform";
import { configureRewritePool, warmRewritePool } from "./rewrite-pool";
import { enginePrecache, fetchWithPrecache } from "./engine-precache";
import { initSeamWasm } from "./seam";

import { bootExtensionSubsystem, installLifecycle, raceBoot, wireDispatchers } from "./lifecycle";

import { ensureSplitConfigSeeded, getFpScript, getRouteKey, getTopSite, isImageLazy, setEngineDegraded, setTopSite, siteProfileFor, ZEOLITE_VERSION } from "./swstate";
import { decodePath, encodeDest, isEnginePath } from "./codec";
import { ALARMS, MGMT, TABS, SCRIPTING, DOWNLOADS, NOTIFY, ACTION, DEVTOOLS, PERMS, bootEnabled, extensions, wakeExtension } from "./extensions";

import { messageListener } from "./control";

import { DIAG, installWorkerErrorTrap } from "./diag";

import { startLoopLag } from "./looplag";

import { ghosteryListFetch, handleFetch, initEngine, persistRoute, routeReady, syncCacheGeneration } from "./request";
import { zlRwArm } from "./zlrw";
import { isOuterAnubisPath, mayRecaptureStrayTopLevelDeep, mintedTopLevelNav, recaptureStrayTopLevel, shouldRecaptureStrayTopLevel, strayTopLevelLoadIsBreakout } from "./stray-toplevel";
import { navHydrate } from "./navstore";

import { withCorp } from "./corp";

import { broadcastEngineUpdate, startUpdateChecks } from "./updates";

declare const self: ServiceWorkerGlobalScope;

startLoopLag();

try {
  if (new URL(self.location.href).searchParams.get("autoTune") === "1") {
    const hw = configureRewritePool({ autoTune: true });
    warmRewritePool(Math.min(hw.maxWorkers, Math.max(2, Math.floor(hw.cores / 2))));
  }
} catch {}
initTransport({ setDegraded: setEngineDegraded });
const bootUa = self.navigator?.userAgent ?? "";
if (bootUa) {
  setEpoxyUserAgent(bootUa);
  setEpoxyIdentityVoice(epoxyVoiceDefaultForUserAgent(bootUa));
}
// Overlap Wisp WebSocket/TLS handshake with SW startup IDB loads.
void wispTransport.ready().catch(() => {});

configureGhostery((input, init) => {
  const dest = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return ghosteryListFetch(dest, init);
});

initTransform({
  routeReady: () => routeReady,
  routeKey: () => getRouteKey(),
  fpScript: () => getFpScript(),
  siteScript: async (base) => (await siteProfileFor(base))?.script ?? null,
  setDegraded: setEngineDegraded,
  lazyImages: isImageLazy,
  fetchAsset: fetchWithPrecache,
});

initSeamWasm().catch((err) => {
  DIAG.emit({
    category: "SERVICE_WORKER",
    severity: "error",
    message: "seam wasm init failed; seam-dependent operations will throw",
    technicalReason: String(err),
  });
});

const cookiesWasmReady = initCookiesWasm().catch((err) => {
  DIAG.emit({
    category: "SERVICE_WORKER",
    severity: "error",
    message: "cookies wasm init failed; cookie jar operations will throw",
    technicalReason: String(err),
  });
});

export { ZEOLITE_VERSION };

console.info(
  " _____              ___ __\n" +
    "/__  /  ___  ____  / (_) /____\n" +
    "  / /  / _ \\/ __ \\/ / / __/ _ \\\n" +
    " / /__/  __/ /_/ / / / /_/  __/\n" +
    "/____/\\___/\\____/_/_/\\__/\\___/",
);
console.info("[Zeolite] runtime " + ZEOLITE_VERSION);

DIAG.emit({ category: "SERVICE_WORKER", severity: "info", message: "engine worker started, runtime " + ZEOLITE_VERSION });
installWorkerErrorTrap(self);

self.addEventListener("install", (e) => {

  installLifecycle(e, prewarmRewriter);
});

const initReady = (async () => {

  stampNetGeneration();

  DL.setResumeFetch((url, init) => wispTransport.fetch(url, { method: "GET", headers: init.headers }));

  let extWired = false;
  const wireExtRuntime = () => {
    if (extWired) return;
    extWired = true;
    void DOWNLOADS.load();
    wireDispatchers({ tabs: TABS, scripting: SCRIPTING, downloads: DOWNLOADS, notify: NOTIFY, action: ACTION, devtools: DEVTOOLS });
    PERMS.setBackend(async (id, op, perms) => {
      const rec =
        op === "grant"
          ? await extensions.grantOptional(id, perms)
          : await extensions.revokeOptional(id, perms);
      return rec ? { permissions: [...rec.permissions], origins: [...rec.hostPermissions] } : null;
    });
  };

  await Promise.allSettled([
    cookiesWasmReady.then(() => jarLoad()),
    navHydrate(),
    DL.load(),
    bootExtensionSubsystem({
      startup: () => extensions.startup(),
      hasExtensions: () => extensions.list().length > 0,
      boot: async () => {
        wireExtRuntime();
        await bootEnabled();
      },
      wireAlarm: () => ALARMS.setWake(wakeExtension),
      wireMgmt: () => MGMT.wire(extensions),
    }),
  ]);

  if (!extWired) {
    // Boot extension runtime on first user install.
    const stop = extensions.onLifecycle(() => {
      stop();
      wireExtRuntime();
      ALARMS.setWake(wakeExtension);
      MGMT.wire(extensions);
    });
  }
})();

initEngine(initReady);
self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {

      try {
        await self.clients.claim();
      } catch {
      }
      await Promise.allSettled([
        broadcastEngineUpdate(),
        wispTransport.ready(),
        navHydrate(),
        syncCacheGeneration(),
        ensureSplitConfigSeeded(),
        enginePrecache.warm(),
      ]);
    })(),
  );
});

startUpdateChecks();

function proxyEvent(e: FetchEvent, over: Record<string, unknown>): FetchEvent {
  return new Proxy(e, {
    get(t, p) {
      if (typeof p === "string" && p in over) return over[p];
      const v = t[p as keyof FetchEvent] as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

let cachedScopePath: string | null = null;
function swScopePath(): string {
  if (cachedScopePath === null) {
    cachedScopePath = new URL(self.registration.scope).pathname;
  }
  return cachedScopePath;
}

self.addEventListener("fetch", (e) => {
  let corpPath = "";
  let corpCoiSkip = false;
  const corpDest = e.request.destination || "";
  let parsedReqUrl: URL | null = null;
  try {
    parsedReqUrl = new URL(e.request.url);
    if (isOuterAnubisPath(e, parsedReqUrl)) return;
    corpPath = parsedReqUrl.pathname;
    corpCoiSkip = mintedTopLevelNav(e, parsedReqUrl);
  } catch {
  }

  const ts = getTopSite();
  if (ts !== null && e.request.mode === "navigate" && e.request.method === "GET" && e.request.destination === "document") {
    try {
      const tu = parsedReqUrl ?? new URL(e.request.url);
      const scopePath = swScopePath();
      const bare = tu.origin === self.location.origin && (tu.pathname === scopePath || tu.pathname === "/index.html") && !isEnginePath(tu.pathname);
      if (bare) {
        if (tu.searchParams.has("zlTopClear")) {
          setTopSite(null);
          e.respondWith(Response.redirect(new URL(scopePath, tu.origin).href, 302));
          return;
        }
        // encodeDest already carries the prefix
        const routeUrl = new URL(encodeDest(ts), tu.origin);
        // navigate-mode requests cannot be cloned via ctor
        const navReq = new Request(routeUrl.href, {
          method: e.request.method,
          headers: e.request.headers,
          credentials: e.request.credentials,
          redirect: e.request.redirect,
          referrer: e.request.referrer,
          integrity: e.request.integrity,
          keepalive: e.request.keepalive,
        } as RequestInit);
        handleFetch(proxyEvent(e, { request: navReq }));
        return;
      }
      if (tu.origin === self.location.origin && isEnginePath(tu.pathname)) {
        const dest = decodePath(tu.pathname);
        if (dest !== null) {
          setTopSite(dest);
          e.respondWith(Response.redirect(new URL(scopePath, tu.origin).href, 302));
          return;
        }
      }
    } catch {
    }
  }

  if (zlRwArm(e, initReady)) return;

  if (shouldRecaptureStrayTopLevel(e)) {
    e.respondWith(recaptureStrayTopLevel(e));
    return;
  }

  const withCorpOrLog = (r: Response | Promise<Response>) =>
    Promise.resolve(r).then(
      (resp) => withCorp(resp, corpPath, corpCoiSkip, corpDest),
      (err: unknown) => {
        DIAG.emit({
          category: "RUNTIME",
          severity: "error",
          cause: "failure",
          message: "respondWith rejection escaped the request engine",
          technicalReason: String(err),
        });
        throw err;
      },
    );

  if (mayRecaptureStrayTopLevelDeep(e)) {
    e.respondWith(
      new Promise<Response>((resolve) => {
        void strayTopLevelLoadIsBreakout(e).catch(() => false).then((breakout) => {
          if (breakout) {
            resolve(recaptureStrayTopLevel(e));
            return;
          }
          handleFetch(proxyEvent(e, { respondWith: (r: Response | Promise<Response>) => resolve(withCorpOrLog(r)) }));
        });
      }),
    );
    return;
  }
  handleFetch(proxyEvent(e, { respondWith: (r: Response | Promise<Response>) => void e.respondWith(withCorpOrLog(r)) }));
});

// in ./extensions/control.ts. This listener only wires them up.
self.addEventListener(
  "message",

  messageListener({
    ready: (async () => {
      await routeReady;

      await raceBoot(initReady, "control-plane boot");
    })(),
    persistRoute,
  }),
);
