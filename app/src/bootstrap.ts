import { fnv1a, hideInitMark, pageOrigin } from "./bootstrap/siteid";
import { applyStorage } from "./bootstrap/storage";
import { applyIsolation } from "./bootstrap/isolation";
import { applyCookie } from "./bootstrap/cookie";
import { applyRelay } from "./bootstrap/relay";
import { applyWs } from "./bootstrap/ws";
import { applyReemit, routeAnchor } from "./bootstrap/mint";
import { applyNavGuard, navqToken } from "./bootstrap/navguard";
import { applyPostMessage } from "./bootstrap/postmsg";
import { applyVirtualOrigin } from "./bootstrap/vorigin";
import { applyVloc, applyAncLoc, installReloadGuard } from "./bootstrap/vloc";
import { applyDocView } from "./bootstrap/docview";
import { applyLocMap } from "./bootstrap/locmap";
import { applyEvalShim } from "./bootstrap/evalshim";
import { applySCTextShim } from "./bootstrap/sctextshim";
import { applyEmbedSync } from "./bootstrap/embedsync";
import { applyAnchorShim, applyUrlShim } from "./bootstrap/anchorshim";
import { runShim } from "./bootstrap/apply";
import { applyLazy } from "./bootstrap/lazy";
import { snapshotSurface, presentSurface } from "./bootstrap/present";
import { nativeFn } from "./bootstrap/native";

const w = window as unknown as Record<string, unknown>;
const loc = w.location as Location;
const ZL = (w.__ZL as { site?: string; vpath?: string; locationOrigin?: "virtual"; evalShim?: "on"; evalProxy?: "on"; queryRoutes?: "on"; evalShimRenamer?: "on"; evalRewrite?: "on"; evalSentinel?: "on"; ancPath?: string; rawFrame?: "on" } | undefined) ?? {};

hideInitMark(w);
snapshotSurface(w as Record<string, any>);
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

runShim("postmsg", applyPostMessage, w, ZL.rawFrame === "on");
runShim("vorigin", applyVirtualOrigin, w);

runShim("vloc", applyVloc, w, ZL.vpath, ZL.locationOrigin, ZL.queryRoutes === "on");
runShim("docview", applyDocView, w);
runShim("ancloc", applyAncLoc, w);

runShim("chrome", () => {
  if (ZL.locationOrigin === "virtual" && ZL.rawFrame === "on") {
  const ch = (w as { chrome?: Record<string, unknown> }).chrome;
  if (ch && typeof ch === "object") {
    for (const k of [
      "setSyncEncryptionKeys",
      "setClientEncryptionKeys",
      "addTrustedSyncEncryptionRecoveryMethod",
    ]) {
      if (typeof ch[k] === "function") continue;
      try {
        Object.defineProperty(ch, k, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: nativeFn(function (): void {}, k, 0),
        });
      } catch {
      }
    }
  }
  }
});

runShim("locmap", applyLocMap, w);

runShim("evalshim", applyEvalShim, w, ZL.locationOrigin, ZL.evalShim, ZL.evalProxy, undefined, ZL.evalShimRenamer, ZL.evalRewrite, ZL.evalSentinel, ZL.ancPath);

runShim("sctext", applySCTextShim, w, ZL.locationOrigin, ZL.evalShim);

runShim("embedsync", applyEmbedSync, w);
if (ZL.locationOrigin === "virtual") {
  runShim("virtual", () => {
    const fd = Object.getOwnPropertyDescriptor(w, "frameElement");
    if (fd?.configurable && typeof fd.get === "function") {
      const nat = fd.get;
      Object.defineProperty(w, "frameElement", {
        configurable: true,
        enumerable: fd.enumerable,
        get(this: unknown): Element | null {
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
        },
      });
    }
    const sw = (navigator as { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
    const hold = (ctl: ServiceWorker | null | undefined): void => {
      if (ctl) try { Object.defineProperty(w, "__zlSwCtl", { value: ctl, configurable: true, enumerable: false }); } catch {}
    };
    if (sw) {
      hold(sw.controller);
      try { sw.addEventListener("controllerchange", () => hold(sw.controller)); } catch {}
    }
    const NP = (w as { Navigator?: { prototype?: Record<string, unknown> } }).Navigator?.prototype;
    if (NP && "serviceWorker" in NP) {
      const SWC = (w as { ServiceWorkerContainer?: { prototype?: object } }).ServiceWorkerContainer?.prototype;
      const inert: Record<string, unknown> = SWC ? Object.create(SWC) : {};
      const never = new Promise<never>(() => {});
      const ro = (k: string, v: unknown) => {
        try { Object.defineProperty(inert, k, { value: v, configurable: true, enumerable: true }); } catch {}
      };
      ro("controller", null);
      ro("ready", never);
      ro("oncontrollerchange", null);
      ro("onmessage", null);
      ro("onmessageerror", null);
      ro("register", nativeFn(() => Promise.reject(new DOMException("ServiceWorker registration is not supported", "SecurityError")), "register", 1));
      ro("getRegistration", nativeFn(() => Promise.resolve(undefined), "getRegistration", 0));
      ro("getRegistrations", nativeFn(() => Promise.resolve([]), "getRegistrations", 0));
      ro("addEventListener", nativeFn(() => {}, "addEventListener", 2));
      ro("removeEventListener", nativeFn(() => {}, "removeEventListener", 2));
      ro("dispatchEvent", nativeFn(() => false, "dispatchEvent", 1));
      ro("startMessages", nativeFn(() => {}, "startMessages", 0));
      try {
        Object.defineProperty(NP, "serviceWorker", { configurable: true, enumerable: true, get() { return inert; } });
      } catch {
        delete NP.serviceWorker;
      }
    }
    const cs = document.currentScript;
    for (const s of Array.from(document.scripts)) {
      if (s === cs) { s.remove(); break; }
      if (/^window\.__ZL=|zl:(?:spa404|blockedNotice|dlIntent|envProbe)|data-zl-cosmetic-dyn/.test(s.textContent || "")) s.remove();
    }
  });
}
// Hide Zeolite's own zl:* SW control messages from page listeners (e.g. Telegram K).
if (ZL.locationOrigin !== "virtual") runShim("swmsg", () => {
  const n = (navigator as { serviceWorker?: EventTarget }).serviceWorker;
  if (!n?.addEventListener) return;
  const A = n.addEventListener.bind(n), R = n.removeEventListener.bind(n), m = new WeakMap<object, EventListener>();
  n.addEventListener = function (t: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    if (t !== "message" || !l) return A(t, l, o);
    let f = m.get(l);
    if (!f) m.set(l, f = (e: Event) => {
      const d = (e as MessageEvent).data as { type?: unknown } | null;
      if (!d || typeof d.type !== "string" || !d.type.startsWith("zl:"))
        typeof l === "function" ? l.call(this, e) : l.handleEvent(e);
    });
    return A(t, f, o);
  };
  n.removeEventListener = (t: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) =>
    R(t, (t === "message" && l && m.get(l)) || l, o);
});
presentSurface(w as Record<string, any>);
