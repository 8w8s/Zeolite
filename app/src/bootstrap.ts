import { fnv1a, hideInitMark, pageOrigin } from "./bootstrap/siteid";
import { applyStorage } from "./bootstrap/storage";
import { applyIsolation } from "./bootstrap/isolation";
import { applyCookie } from "./bootstrap/cookie";
import { applyRelay } from "./bootstrap/relay";
import { applyWs } from "./bootstrap/ws";
import { applyReemit, routeAnchor } from "./bootstrap/mint";
import { applyNavGuard, navqToken } from "./bootstrap/navguard";
import { applyFindLoad } from "./bootstrap/findload";
import { applyPostMessage } from "./bootstrap/postmsg";
import { applyEruda } from "./bootstrap/eruda";
import { applyVirtualOrigin } from "./bootstrap/vorigin";
import { applyVloc, applyAncLoc, installReloadGuard } from "./bootstrap/vloc";
import { applyLocMirror } from "./bootstrap/locmirror";
import { applyDocView } from "./bootstrap/docview";
import { applyLocMap } from "./bootstrap/locmap";
import { applyEvalShim } from "./bootstrap/evalshim";
import { applySCTextShim } from "./bootstrap/sctextshim";
import { applyEmbedSync } from "./bootstrap/embedsync";
import { applyAnchorShim, applyUrlShim } from "./bootstrap/anchorshim";
import { runShim } from "./bootstrap/apply";
import { applyLazy } from "./bootstrap/lazy";
import { snapshotSurface, presentSurface } from "./bootstrap/present";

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
runShim("findload", applyFindLoad, w);

runShim("postmsg", applyPostMessage, w, ZL.rawFrame === "on");
runShim("eruda", applyEruda, w);
runShim("vorigin", applyVirtualOrigin, w);

runShim("vloc", applyVloc, w, ZL.vpath, ZL.locationOrigin, ZL.queryRoutes === "on");
runShim("docview", applyDocView, w);
runShim("ancloc", applyAncLoc, w);
runShim("locmirror", applyLocMirror, w);

runShim("chrome", () => {
  if (ZL.locationOrigin === "virtual") {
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
          value: function (): void {},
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
    if (NP && "serviceWorker" in NP) delete NP.serviceWorker;
    const cs = document.currentScript;
    for (const s of Array.from(document.scripts)) {
      if (s === cs) { s.remove(); break; }
      if (/^window\.__ZL=|zl:(?:spa404|blockedNotice|dlIntent|envProbe)|data-zl-cosmetic-dyn/.test(s.textContent || "")) s.remove();
    }
  });
}
presentSurface(w as Record<string, any>);
