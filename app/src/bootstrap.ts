import { fnv1a, hideInitMark, inertServiceWorker, pageOrigin } from "./bootstrap/siteid";
import { applyStorage } from "./bootstrap/storage";
import { applyIsolation } from "./bootstrap/isolation";
import { applyCookie } from "./bootstrap/cookie";
import { applyRelay } from "./bootstrap/relay";
import { applyWs } from "./bootstrap/ws";
import { applyReemit, lookupMinted, routeAnchor } from "./bootstrap/mint";
import { applyNavGuard, navqToken } from "./bootstrap/navguard";
import { applyVloc, applyAncLoc, applyIntersectionObserver, installReloadGuard } from "./bootstrap/vloc";
import { applyDocView } from "./bootstrap/docview";
import { applyLocMap } from "./bootstrap/locmap";
import { anchorVirtual, applyAnchorShim, applyUrlShim, NativeURL } from "./bootstrap/anchorshim";
import { runShim } from "./bootstrap/apply";
import { applyLazy } from "./bootstrap/lazy";
import { snapshotSurface, presentSurface } from "./bootstrap/present";
import { EVAL_BRIDGE, installToString, markNative, nativeFn, nativeGetter } from "./bootstrap/native";

const w = window as unknown as Record<string, unknown>;
const loc = w.location as Location;
const ZL = (w.__ZL as { site?: string; vpath?: string; locationOrigin?: "virtual"; evalShim?: "on"; evalProxy?: "on"; queryRoutes?: "on"; evalShimRenamer?: "on"; evalRewrite?: "on"; evalSentinel?: "on"; perfStack?: "on";
  noEval?: "on"; ancPath?: string; rawFrame?: "on" } | undefined) ?? {};

hideInitMark(w);
if (ZL.locationOrigin === "virtual" && w.__zlVO === "null") { try { delete w.__zlVO; } catch {} }
snapshotSurface(w as Record<string, any>);
installToString(w as Record<string, any>);
const site = ZL.site || fnv1a(pageOrigin(document.baseURI) || "unknown");

const P = "zl:" + site + ":";

runShim("reloadguard", installReloadGuard, w);
runShim("lazy", applyLazy, w);
const st = runShim("storage", applyStorage, w, P) as ReturnType<typeof applyStorage>;
runShim("cookie", applyCookie, site);
runShim("relay", applyRelay, w, site, loc.href);
runShim("ws", applyWs, w);

runShim("reemit", applyReemit, w, routeAnchor(loc.href), navqToken(loc.search));
runShim("isolation", applyIsolation, w, P, st);
runShim("navguard", applyNavGuard, w, loc.href, loc.origin, site);

runShim("anchor", applyAnchorShim, w);

runShim("url", applyUrlShim, w);

try { Object.defineProperty(w, "__zlPostBridge", { value: { presentSurface }, configurable: true, enumerable: false }); } catch {}

runShim("vloc", applyVloc, w, ZL.vpath, ZL.locationOrigin, ZL.queryRoutes === "on");
runShim("docview", applyDocView, w);
runShim("ancloc", applyAncLoc, w);
runShim("io", applyIntersectionObserver, w);



runShim("locmap", applyLocMap, w);

if (ZL.locationOrigin === "virtual" && (ZL.evalShim === "on" || ZL.evalShimRenamer === "on" || ZL.evalRewrite === "on" || ZL.evalSentinel === "on" || ZL.perfStack === "on" || ZL.noEval === "on" || ZL.evalProxy === "on")) {
  try {
    Object.defineProperty(w, EVAL_BRIDGE, {
      value: { lookupMinted, anchorVirtual, NativeURL, markNative, nativeGetter },
      configurable: true,
      enumerable: false,
    });
  } catch {}
}

try { if (w.parent && w.parent !== w && w.parent === w.top) (w.__zlLazyAsk as ((n: string) => void) | undefined)?.("embedsync"); } catch {}
if (ZL.locationOrigin === "virtual") {
  runShim("virtual", () => {
    const fd = Object.getOwnPropertyDescriptor(w, "frameElement");
    if (fd?.configurable && typeof fd.get === "function") {
      const nat = fd.get;
      const feGet = function (this: unknown): Element | null {
        const el = nat.call(this) as Element | null;
        if (!el) return null;
        try {
          const emb = el.ownerDocument?.defaultView as Record<string, unknown> | null;
          if (!emb || !("__zl" in emb)) return null;
          if (typeof w.__zlVO === "string" && typeof emb.__zlVO === "string" && w.__zlVO !== emb.__zlVO) return null;
          return el;
        } catch {
          return null;
        }
      };
      Object.defineProperty(w, "frameElement", {
        configurable: true,
        enumerable: fd.enumerable,
        get: nativeGetter("frameElement", feGet) ?? feGet,
      });
    }
    inertServiceWorker(w);
    const cs = document.currentScript;
    for (const s of Array.from(document.scripts)) {
      if (s === cs) { s.remove(); break; }
      if (/^window\.__ZL=|zl:(?:spa404|blockedNotice|dlIntent|envProbe)/.test(s.textContent || "")) s.remove();
    }
  });
}
// Hide Zeolite's own zl:* SW control messages from page listeners (e.g. Telegram K).
if (ZL.locationOrigin !== "virtual") runShim("swmsg", () => {
  const n = (navigator as { serviceWorker?: EventTarget & { onmessage?: ((ev: MessageEvent) => unknown) | null } }).serviceWorker;
  if (!n?.addEventListener) return;
  const proto = (w as { ServiceWorkerContainer?: { prototype?: Record<string, unknown> } }).ServiceWorkerContainer?.prototype;
  const A = n.addEventListener, R = n.removeEventListener, m = new WeakMap<object, EventListener>();
  const isZl = (e: Event): boolean => {
    const d = (e as MessageEvent).data as { type?: unknown } | null;
    return !!d && typeof d.type === "string" && d.type.startsWith("zl:");
  };
  const addWrap = nativeFn(function (this: unknown, t: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    if (this !== n || t !== "message" || !l) return A.call(this, t, l, o);
    let f = m.get(l);
    if (!f) m.set(l, f = (e: Event) => {
      if (!isZl(e)) typeof l === "function" ? l.call(this, e) : l.handleEvent(e);
    });
    return A.call(this, t, f, o);
  }, "addEventListener", 2);
  const remWrap = nativeFn(function (this: unknown, t: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    return R.call(this, t, (this === n && t === "message" && l && m.get(l)) || l, o);
  }, "removeEventListener", 2);
  if (proto) {
    try { Object.defineProperty(proto, "addEventListener", { value: addWrap, configurable: true, writable: true }); } catch {}
    try { Object.defineProperty(proto, "removeEventListener", { value: remWrap, configurable: true, writable: true }); } catch {}
    const omd = Object.getOwnPropertyDescriptor(proto, "onmessage");
    if (omd?.configurable && typeof omd.get === "function" && typeof omd.set === "function") {
      let cur: ((ev: MessageEvent) => unknown) | null = null;
      const og = omd.get, os = omd.set;
      Object.defineProperty(proto, "onmessage", {
        ...omd,
        get(this: unknown) { return this === n ? cur : og.call(this); },
        set(this: unknown, fn: unknown) {
          if (this !== n) { os.call(this, fn); return; }
          cur = typeof fn === "function" ? (fn as (ev: MessageEvent) => unknown) : null;
          os.call(this, cur ? (e: MessageEvent) => { if (!isZl(e)) return cur!.call(this, e); } : null);
        },
      });
    }
  } else {
    n.addEventListener = addWrap as typeof n.addEventListener;
    n.removeEventListener = remWrap as typeof n.removeEventListener;
  }
});
// Globalize passkey degradation under proxy origin (disable conditional autofill loops + SecurityError -> NotAllowedError).
try {
  const PKC = (globalThis as { PublicKeyCredential?: { isConditionalMediationAvailable?: () => Promise<boolean> } }).PublicKeyCredential;
  if (PKC && typeof PKC.isConditionalMediationAvailable === "function") {
    Object.defineProperty(PKC, "isConditionalMediationAvailable", { configurable: true, writable: true, value: () => Promise.resolve(false) });
  }
  const creds = (globalThis as { navigator?: { credentials?: object } }).navigator?.credentials;
  const cProto = creds ? Object.getPrototypeOf(creds) : null;
  if (cProto) {
    for (const name of ["get", "create"] as const) {
      const d = Object.getOwnPropertyDescriptor(cProto, name);
      if (!d || typeof d.value !== "function") continue;
      d.value = new Proxy(d.value, {
        apply(target, selfArg, args) {
          const o = args[0] as { publicKey?: unknown; mediation?: string; signal?: AbortSignal } | undefined;
          if (name === "get" && o?.publicKey && o.mediation === "conditional") {
            return new Promise((_, rej) => {
              const s = o.signal;
              const ab = () => rej(new DOMException("The operation was aborted.", "AbortError"));
              if (s?.aborted) ab();
              else s?.addEventListener("abort", ab, { once: true });
            });
          }
          const out = Reflect.apply(target, selfArg, args) as Promise<unknown> | null;
          if (!o?.publicKey || !out || typeof out.then !== "function") return out;
          return out.then(undefined, (err: { name?: string }) => {
            if (err && err.name === "SecurityError") {
              throw new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");
            }
            throw err;
          });
        },
      });
      Object.defineProperty(cProto, name, d);
    }
  }
} catch {}
