import { applyReemit, mintRoute } from "./mint";
import { applyCookie } from "./cookie";
import { applyIsolation } from "./isolation";
import { applyStorage } from "./storage";
type PostHooks = {
  applySenderShim?: (win: Record<string, unknown>, rawIdentity?: boolean) => void;
  hookSubcontext?: (parent: Record<string, unknown>, child: Record<string, unknown>, opaque?: boolean) => void;
  pendingProxiedFrame?: (parent: Record<string, unknown>, child: unknown) => boolean;
  recordShadowRoot?: (win: Record<string, unknown>, root: Record<string, unknown>) => void;
};
const isChallengePath = (u: unknown): boolean =>
  typeof u === "string" && u.includes("/cdn-cgi/challenge-platform/");
const postHooks = (win: Record<string, unknown>): PostHooks | undefined =>
  win.__zlPostHooks as PostHooks | undefined;
const applySenderShim = (win: Record<string, unknown>): void => {
  const raw = (win.__ZL as { rawFrame?: string } | undefined)?.rawFrame === "on";
  postHooks(win)?.applySenderShim?.(win, raw);
};
const hookSubcontext = (parent: Record<string, unknown>, child: Record<string, unknown>, opaque = false): void => {
  postHooks(parent)?.hookSubcontext?.(parent, child, opaque);
};
const pendingProxiedFrame = (parent: Record<string, unknown>, child: unknown): boolean =>
  postHooks(parent)?.pendingProxiedFrame?.(parent, child) === true;
const recordShadowRoot = (win: Record<string, unknown>, root: Record<string, unknown>): void => {
  postHooks(win)?.recordShadowRoot?.(win, root);
};
import { anchorVirtual, NativeURL } from "./anchorshim";
import { embedPopup, popupFacade } from "./embed-bridge";
import { installToString, nativeFn, nativeGetter } from "./native";
import { presentSurface, snapshotSurface } from "./present";

import { NAV, NAVP } from "../nav-constants";
export { NAV, NAVP };


const SWEEP_MAX_ELEMENTS = 8192;
export const SWEEP_MAX_ROOTS = 64;

const RW_REALMS = new WeakSet<object>();
const RW_PRELUDE_DONE = new WeakSet<object>();
const GUARDED_DOCS = new WeakSet<object>();
const RW_PRELUDE =
  "<script>try{window.__zlAnc=(function(){var w=window;for(;;){var p;try{p=w.parent}catch(e){break}if(!p||p===w)break;try{void p.document}catch(e){break}w=p}return w})()}catch(e){}try{if(!window.__zl){var a=window.__zlAnc;window.__zl=(a&&a.__zl)||window.location}}catch(e){}</script>";
const RW_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const RW_SRC_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const RW_TYPE_RE = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const RW_REL_RE = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const RW_HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const RW_LINK_RE = /<link\b([^>]*)>/gi;
const SRCDOC_ATTR_RE = /(\s(?:href|src|action|formaction|poster|background|cite|data)\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/gi;
const SRCDOC_PRELUDE =
  "try{parent.__zlSub(window)}catch(e){}try{document.currentScript&&document.currentScript.remove()}catch(e){}";
const opaqueSandboxed = new WeakSet<object>();

const injectSrcdocPrelude = (html: string): string => {
  if (html.indexOf("__zlSub(window)") >= 0) return html;
  const nm = /\bnonce\s*=\s*(?:"([A-Za-z0-9+/=_-]+)"|'([A-Za-z0-9+/=_-]+)')/i.exec(html);
  const nonce = nm ? nm[1] ?? nm[2] : "";
  const tag = (nonce ? `<script nonce="${nonce}">` : "<script>") + SRCDOC_PRELUDE + "</script>";
  const dt = /^\s*<!doctype[^>]*>/i.exec(html);
  const at = dt ? dt[0].length : 0;
  return html.slice(0, at) + tag + html.slice(at);
};

function ownOriginPath(v: string, origin: string): string | null {
  let u: URL;
  try {
    u = new NativeURL(v);
  } catch {
    return null;
  }

  return /^https?:$/.test(u.protocol) && u.origin === origin ? u.pathname + u.search : null;
}

export const navExcluded = (v: string, engPrefix?: string): boolean =>
  !v ||
  (!!engPrefix && v.startsWith(engPrefix)) ||
  v[0] === "#" ||
  v.startsWith("//") ||
  v.startsWith("/__zl_") ||
  v === "/bootstrap.js" ||
  v === "/bootstrap-eval.js" ||
  v === "/bootstrap-postmsg.js" ||

  v === "/evalrw.js" ||
  v === "/rewriter_wasm.js" ||
  v === "/rewriter_wasm_bg.wasm" ||
  v.startsWith("/zlsw") ||
  v.startsWith("/zl-") ||
  /^[a-z][a-z0-9+.-]*:/i.test(v);

export const tokenShaped = (v: string): boolean => {
  const seg = v.split("/")[2] ?? "";
  return /^[\w-]{12,}$/.test(seg);
};

export function navqToken(search: string): string | null {
  const m = /(?:^|[?&])zlNavh=([^&#]+)/.exec(search);
  return m ? m[1] : null;
}

export function makeRel(
  routePath: string | undefined,
  origin: string,
  navq?: string | null,
): (v: string) => string | null {
  const engPrefix = routePath?.match(/^\/[^\/]+\//)?.[0];

  const navArm =
    !!navq &&
    !!routePath &&
    routePath !== "/" &&
    !navExcluded(routePath) &&
    !tokenShaped(routePath) &&
    routePath.indexOf(NAVP + "/") < 0;
  return (v: string): string | null => {

    const s = String(v);
    const p = ownOriginPath(s, origin) ?? s;
    if (
      !routePath ||
      (!engPrefix && !navArm) ||
      navExcluded(p, engPrefix) ||
      tokenShaped(p) ||
      p.indexOf(NAVP + "/") >= 0
    )
      return null;

    const cut = p.indexOf("#");
    const body = cut < 0 ? p : p.slice(0, cut);
    const tail = cut < 0 ? "" : p.slice(cut);
    return (
      routePath +
      NAVP +
      "/" +
      encodeURIComponent(body) +

      (navArm ? "?zlNavh=" + navq + tail : tail)
    );
  };
}

const NG_ENC = new TextEncoder();
function navB64u(s: string): string {
  let binary = "";
  for (const byte of NG_ENC.encode(s)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function navEncode(u: string): string {

  const cut = u.indexOf("#");
  const body = cut < 0 ? u : u.slice(0, cut);
  const tail = cut < 0 ? "" : u.slice(cut);
  return NAV + "/" + navB64u(body) + tail;
}

type AnyRecord = Record<string, any>;

export function applyNavGuard(
  w: Record<string, unknown>,
  loc: string,
  engineOrigin: string,

  site?: string,
  childRealm = false,
): void {

  const destAbs = (v: string): string | null => {
    let u: URL;
    try {
      u = new NativeURL(String(v), loc);
    } catch {
      return null;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.origin === engineOrigin) return null;
    return u.href;
  };
  const rewire = (v: string): string => {
    const d = destAbs(v);
    return d === null ? String(v) : navEncode(d);
  };

  let ownRoutePath: string | undefined;
  let ownNavq: string | null = null;
  try {
    const own = new NativeURL(loc);
    ownRoutePath = own.pathname;

    ownNavq = navqToken(own.search);
  } catch {

  }
  const navRel = makeRel(ownRoutePath, engineOrigin, ownNavq);

  const raw = new WeakMap<object, Record<string, string>>();
  const deferredFrames = new WeakSet<object>();
  const suppressedFrames = new WeakSet<object>();
  const deferFrame = (el: AnyRecord): void => {
    deferredFrames.add(el);
    if (suppressedFrames.has(el) || typeof el.addEventListener !== "function") return;
    suppressedFrames.add(el);
    try {
      // Suppress the synthetic about:blank load fired while mintRoute is in flight.
      el.addEventListener(
        "load",
        (ev: Event) => {
          if (deferredFrames.has(el)) ev.stopImmediatePropagation();
        },
        true,
      );
    } catch {
    }
  };

  type Mode = "sync" | "swap" | "defer";
  const mintUp = (
    el: AnyRecord,
    key: string,
    wrote: string,
    dest: string,
    write: (v: string) => void,
    isDeferFrame = false,
  ): void => {
    mintRoute(dest, true).then((route) => {
      if (isDeferFrame) deferredFrames.delete(el);
      if (raw.get(el)?.[key] !== wrote) return;
      try {
        write(route ?? navEncode(dest));
      } catch {
      }
    });
  };
  let ttPol: { createScriptURL?: (s: string) => unknown; createHTML?: (s: string) => unknown } | null | undefined;
  const wrapTT = (orig: unknown, out: string): unknown => {
    if (typeof orig === "string") return out;
    try {
      const tt = w.trustedTypes as {
        isScriptURL?: (v: unknown) => boolean;
        isHTML?: (v: unknown) => boolean;
        createPolicy?: (n: string, r: Record<string, (s: string) => string>) => {
          createScriptURL?: (s: string) => unknown;
          createHTML?: (s: string) => unknown;
        };
      } | undefined;
      if (!tt) return out;
      const isSU = tt.isScriptURL?.(orig) === true;
      const isH = !isSU && tt.isHTML?.(orig) === true;
      if (!isSU && !isH) return out;
      if (ttPol === undefined) {
        try {
          ttPol = typeof tt.createPolicy === "function"
            ? tt.createPolicy("rt-n", { createScriptURL: (x: string) => x, createHTML: (x: string) => x })
            : null;
        } catch {
          ttPol = null;
        }
      }
      if (!ttPol) return out;
      return isSU ? ttPol.createScriptURL!(out) : ttPol.createHTML!(out);
    } catch {
      return out;
    }
  };
  const guardProp = (
    proto: AnyRecord,
    prop: string,
    mode: Mode,
    nav: boolean,
    xf?: (el: AnyRecord, v: string) => string,
  ): void => {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set || !d.get) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: true,
      get(this: AnyRecord) {
        const rw = raw.get(this)?.[prop];
        if (rw !== undefined) {
          if (rw && !/^[a-z][a-z0-9+.-]*:/i.test(rw)) {
            const base = (w.__zl as { href?: unknown } | undefined)?.href;
            if (typeof base === "string" && base) {
              try { return new NativeURL(rw, base).href; } catch {}
            }
          }
          return rw;
        }
        const n = d.get!.call(this);

        const v = anchorVirtual(n);
        if (v !== undefined) return v;
        const vo = w.__zlVO;
        const orig = (w.location as Location | undefined)?.origin;
        if (typeof vo === "string" && vo && orig && typeof n === "string" && n.startsWith(orig + "/") && !n.includes("/j/") && !n.includes("/__zl_")) {
          return vo + n.slice(orig.length);
        }
        return n;
      },
      set(this: AnyRecord, v: string) {
        const s = String(v);
        const m = raw.get(this);
        if (m) m[prop] = s;
        else raw.set(this, { [prop]: s });
        if (xf) {
          d.set!.call(this, wrapTT(v, xf(this, s)));
          return;
        }
        const dest = destAbs(s);
        if (dest === null) {
          const out = nav ? navRel(s) ?? s : s;
          d.set!.call(this, out === s ? v : wrapTT(v, out));
          return;
        }
        const isDeferFrame = mode === "defer" && prop === "src";
        if (isDeferFrame) deferFrame(this);
        if (mode === "defer") d.set!.call(this, "");
        else d.set!.call(this, wrapTT(v, navEncode(dest)));
        if (mode !== "sync") mintUp(this, prop, s, dest, (r) => d.set!.call(this, wrapTT(v, r)), isDeferFrame);
      },
    });
  };
  const guardAttr = (
    proto: AnyRecord,
    attr: string,
    mode: Mode,
    nav: boolean,
    xf?: (el: AnyRecord, v: string) => string,
  ): void => {
    const O = proto.setAttribute;
    if (typeof O !== "function") return;

    proto.setAttribute = function (this: AnyRecord, n: string, v: string) {
      const hit = String(n).toLowerCase() === attr;
      if (!hit) return O.call(this, n, v);
      const s = String(v);
      const m = raw.get(this);
      if (m) m[attr] = s;
      else raw.set(this, { [attr]: s });
      if (xf) return O.call(this, n, wrapTT(v, xf(this, s)));
      const dest = destAbs(s);
      if (dest === null) {
        const out = nav ? navRel(s) ?? s : s;
        return O.call(this, n, out === s ? v : wrapTT(v, out));
      }
      const isDeferFrame = mode === "defer" && attr === "src";
      if (isDeferFrame) deferFrame(this);
      if (mode === "defer") O.call(this, n, "");
      else O.call(this, n, wrapTT(v, navEncode(dest)));
      if (mode !== "sync") mintUp(this, attr, s, dest, (r) => O.call(this, n, wrapTT(v, r)), isDeferFrame);
    };
  };

  const safe = (f: () => void) => {
    try {
      f();
    } catch {
    }
  };

  const FORM_PROTO = w.HTMLFormElement as AnyRecord | undefined;
  const FORM_SET = FORM_PROTO
    ? (FORM_PROTO.prototype.setAttribute as (
        this: AnyRecord,
        n: string,
        v: string,
      ) => void)
    : undefined;

  const table: Array<[AnyRecord | undefined, string, Mode, boolean]> = [
    [w.HTMLAnchorElement as AnyRecord, "href", "swap", true],
    [w.HTMLAreaElement as AnyRecord, "href", "swap", true],
    [w.HTMLIFrameElement as AnyRecord, "src", "defer", true],
    [w.HTMLFormElement as AnyRecord, "action", "defer", true],
    [w.HTMLLinkElement as AnyRecord, "href", "defer", false],
    [w.HTMLScriptElement as AnyRecord, "src", "sync", false],
  ];
  for (const [C, prop, mode, nav] of table) {
    if (!C) continue;
    const proto = C.prototype;
    safe(() => guardProp(proto, prop, mode, nav));
    safe(() => guardAttr(proto, prop, mode, nav));
  }

  const rewireSrcdocText = (v: string): string =>
    v.replace(
      SRCDOC_ATTR_RE,
      (_m: string, p: string, val: string) => {
        if (val.length > 1 && (val[0] === '"' || val[0] === "'"))
          return p + val[0] + rewire(val.slice(1, -1)) + val[0];
        return p + rewire(val);
      },
    );

  const rewireSrcdoc = (v: string, el?: object): string => {
    let out = "";
    let last = 0;
    for (const m of v.matchAll(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi)) {
      const at = m.index ?? 0;
      out += rewireSrcdocText(v.slice(last, at));
      const open = m[1];
      out += rewireSrcdocText(open) + m[0].slice(open.length);
      last = at + m[0].length;
    }
    const res = out + rewireSrcdocText(v.slice(last));
    const needPrelude = (!!el && opaqueSandboxed.has(el)) || /<script\b/i.test(res);
    return needPrelude ? injectSrcdocPrelude(res) : res;
  };
  /* Opaque sandbox frames (allow-scripts without allow-same-origin) lose SW
     control in Chromium so engine-rewritten iframe routes 404/503; keep them
     same-origin when scripts are already permitted. */
  const ensureSwSandbox = (v: string, el?: object): string => {
    if (/\ballow-scripts\b/i.test(v) && !/\ballow-same-origin\b/i.test(v)) {
      if (el) opaqueSandboxed.add(el);
      return v + " allow-same-origin";
    }
    return v;
  };
  const IFR = w.HTMLIFrameElement as AnyRecord | undefined;
  if (IFR) {
    safe(() => guardProp(IFR.prototype, "srcdoc", "sync", false, (el, v) => rewireSrcdoc(v, el)));
    safe(() => guardAttr(IFR.prototype, "srcdoc", "sync", false, (el, v) => rewireSrcdoc(v, el)));
    safe(() => guardAttr(IFR.prototype, "sandbox", "sync", false, (el, v) => ensureSwSandbox(v, el)));
    safe(() => {
      const sd = Object.getOwnPropertyDescriptor(IFR.prototype, "sandbox");
      const DTL = w.DOMTokenList as AnyRecord | undefined;
      const sbLists = new WeakMap<object, object>();
      if (sd && (sd.get || sd.set)) {
        Object.defineProperty(IFR.prototype, "sandbox", {
          configurable: true,
          enumerable: true,
          get(this: AnyRecord) {
            const list = sd.get ? sd.get.call(this) : undefined;
            if (list && typeof list === "object") sbLists.set(list as object, this);
            return list;
          },
          set(this: AnyRecord, v: unknown) {
            if (sd.set) sd.set.call(this, typeof v === "string" ? ensureSwSandbox(v, this) : v);
          },
        });
      }
      if (DTL && DTL.prototype && typeof (DTL.prototype as AnyRecord).add === "function") {
        const origAdd = (DTL.prototype as AnyRecord).add as (...a: string[]) => void;
        (DTL.prototype as AnyRecord).add = function (this: AnyRecord, ...tokens: string[]) {
          const owner = sbLists.get(this);
          if (
            owner &&
            tokens.some((t) => /^allow-scripts$/i.test(String(t))) &&
            !tokens.some((t) => /^allow-same-origin$/i.test(String(t)))
          ) {
            opaqueSandboxed.add(owner);
            return origAdd.apply(this, [...tokens, "allow-same-origin"]);
          }
          return origAdd.apply(this, tokens);
        };
      }
    });

    let ing = false;
    for (const prop of ["contentWindow", "contentDocument"]) {
      safe(() => {
        const d = Object.getOwnPropertyDescriptor(IFR.prototype, prop);
        if (!d || !d.get) return;
        Object.defineProperty(IFR.prototype, prop, {
          configurable: true,
          enumerable: true,
          get(this: AnyRecord) {
            if (!ing) {
              ing = true;
              try {
                guardChild(this);
              } finally {
                ing = false;
              }
            }
            return d.get!.call(this);
          },
        });
      });
    }
  }

  const META = w.HTMLMetaElement as AnyRecord | undefined;
  if (META) {
    const rewireMeta = (el: AnyRecord, v: string): string =>
      String(el.httpEquiv ?? "").toLowerCase() === "refresh"
        ? v.replace(
            /(url\s*=\s*)(["']?)([^"']*)\2/i,
            (_m: string, p: string, q: string, u: string) => p + q + rewire(u) + q,
          )
        : v;
    safe(() => guardProp(META.prototype, "content", "sync", false, rewireMeta));
    safe(() => guardAttr(META.prototype, "content", "sync", false, rewireMeta));
  }

  const sriGuard = (C: AnyRecord | undefined): void => {
    const proto = C && C.prototype;
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, "integrity");
    if (d && d.set && d.get) {
      Object.defineProperty(proto, "integrity", {
        configurable: true,
        enumerable: true,
        get(this: AnyRecord) {
          return raw.get(this)?.["integrity"] ?? d.get!.call(this);
        },
        set(this: AnyRecord, v: string) {
          const s = String(v);
          const m = raw.get(this);
          if (m) m["integrity"] = s;
          else raw.set(this, { integrity: s });
        },
      });
    }
    const O = proto.setAttribute;
    if (typeof O !== "function") return;
    proto.setAttribute = function (this: AnyRecord, n: string, v: string) {
      if (String(n).toLowerCase() !== "integrity") return O.call(this, n, v);
      const s = String(v);
      const m = raw.get(this);
      if (m) m["integrity"] = s;
      else raw.set(this, { integrity: s });
    };
  };
  safe(() => sriGuard(w.HTMLScriptElement as AnyRecord | undefined));
  safe(() => sriGuard(w.HTMLLinkElement as AnyRecord | undefined));

  const OW = w.open;
  /* A framed page never opens a real browser window: a popup request
     goes to the embedder as a new in-app tab. Only a top-level
     document, which has no embedder to ask, keeps the platform open. */
  const framed = ((): boolean => {
    try {
      const par = w.parent as AnyRecord | undefined;
      return !!par && par !== w && typeof (par as AnyRecord).postMessage === "function";
    } catch {
      return false;
    }
  })();
  const hostOpen = (v: string): null => {
    const d = destAbs(v);
    const href = d ?? (/^https?:\/\//i.test(String(v)) ? String(v) : "");
    try {
      if (framed) {
        if (href) {
          const locOrig = (w.location as AnyRecord | undefined)?.origin; const targetOrigin = (typeof locOrig === "string" && locOrig !== "null") ? locOrig : "*";
          (w.parent as AnyRecord).postMessage({ zl: "navigate", data: { href, newTab: true } }, targetOrigin);
        }
      } else if (typeof OW === "function") {
        (OW as AnyRecord).call(w, rewire(v), "_blank", "noopener");
      }
    } catch {
    }
    return null;
  };
  if (typeof OW === "function") {
    safe(() => {
      w.open = function (this: AnyRecord, u?: string | URL, t?: string, f?: string) {
        const s = u == null ? undefined : typeof u === "string" ? u : u.href;

        if (s != null && /^_(top|parent)$/i.test(t ?? "")) {
          const d = destAbs(s);
          if (d !== null && embedPopup(w, d, () => hostOpen(d), true)) {
            return ((/^_top$/i.test(t ?? "") ? w.top : w.parent) as unknown) ?? null;
          }
        }
        if (!/^_(self|top|parent)$/i.test(t ?? "") &&
            embedPopup(w, s ?? "", () => hostOpen(s ?? ""), false,
              t == null || t[0] === "_" ? "" : t))
            return popupFacade(w);
        if (s == null) return framed ? null : (OW as AnyRecord).call(this, u, t, f);
        const d = destAbs(s);
        if (!d) return framed ? hostOpen(s) : (OW as AnyRecord).call(this, rewire(s), t, f);

        if (framed) return hostOpen(d);
        try {
          return (OW as AnyRecord).call(this, navEncode(d), t, f);
        } catch {
          return null;
        }
      };
    });
  }

  const AE = w.addEventListener as
    | ((t: string, fn: (e: Event) => void, c?: boolean) => void)
    | undefined;
  if (typeof AE === "function") {

    const driven = new WeakSet<object>();
    const drivePopup = (ev: Event): void => {
      const e = ev as MouseEvent;
      if (e.defaultPrevented) return;
      const btn = e.button ?? 0;
      if (btn !== 0 && btn !== 1) return;
      let n = e.target as AnyRecord | null;
      while (n && String(n.tagName ?? "").toUpperCase() !== "A")
        n = (n.parentNode as AnyRecord | null) ?? null;
      if (!n) return;
      const href = String(n.href ?? "");
      if (!href) return;
      const tgt = String(n.target ?? "").toLowerCase();
      const popup =
        tgt === "_blank" || btn === 1 || e.ctrlKey || e.metaKey || e.shiftKey;
      if (!popup && tgt !== "_top" && tgt !== "_parent") return;
      if (driven.has(n)) { ev.preventDefault(); return; }
      if (popup && embedPopup(w, href, () => hostOpen(href), false, tgt[0] === "_" ? "" : tgt)) {
        ev.preventDefault();
        driven.add(n);
        setTimeout(() => driven.delete(n));
        return;
      }
      const d = destAbs(href);
      if (d === null) return;

      ev.preventDefault();
      driven.add(n);
      if (popup) {

        if (framed) {
          hostOpen(d);
        } else if (typeof OW === "function") {
          const rel = String(n.rel ?? "");
          const keepOpener = /(^|\s)opener(\s|$)/i.test(rel);
          const feats = keepOpener ? "" : /no(open|referr)er/i.test(rel) || tgt === "_blank" ? "noopener" : "";
          const name = tgt === "_blank" ? "_blank" : "";
          try {
            (OW as AnyRecord).call(w, navEncode(d), name, feats);
          } catch {
          }
        }
        setTimeout(() => driven.delete(n));
        return;
      }
      const driveNative = (): void => {
        mintRoute(d, true).then((route) => {
          const r = route ?? navEncode(d);
          try {
            driven.delete(n);
            const tw =
              tgt === "_top"
                ? (w.top as AnyRecord | undefined)
                : tgt === "_parent"
                  ? (w.parent as AnyRecord | undefined)
                  : w;
            const l = tw && (tw.location as { href: string } | undefined);
            if (l) l.href = r;
          } catch {
          }
        });
      };

      embedPopup(w, d, driveNative, true) || driveNative();
    };
    safe(() => AE.call(w, "click", drivePopup, true));
    safe(() => AE.call(w, "auxclick", drivePopup, true));
  }

  const loadHooked = new WeakSet<object>();

  const armRwRealm = (w0: AnyRecord, engineOrigin: string): void => {

    let w = w0;
    try {
      const dv = w0.document && (w0.document as AnyRecord).defaultView;
      if (dv && dv !== w0) w = dv as AnyRecord;
    } catch {
    }
    try { if (isChallengePath(w.location?.href)) return; } catch {}
    if (RW_REALMS.has(w) || RW_REALMS.has(w0)) return;
    RW_REALMS.add(w);
    RW_REALMS.add(w0);
    try {
      if (w.top !== w) {
        const D = w.Document as AnyRecord | undefined;
        const proto = D && (D.prototype as AnyRecord | undefined);
        if (proto && typeof proto.write === "function") {
          const pickXhr = () =>
            typeof XMLHttpRequest === "function" ? XMLHttpRequest : w.XMLHttpRequest;

          const rwSync = (method: string, url: string, body: string | null): { status: number; text: string } | null => {
            try {
              const XHR = pickXhr();
              const x = new XHR();
              x.open(method, url, false);
              if (body !== null) x.setRequestHeader("Content-Type", "text/plain; charset=utf-8");
              x.send(body);
              return { status: x.status, text: x.responseText };
            } catch {
              return null;
            }
          };
          const rwEsc = (s: string): string => s.replace(/<\/script/gi, "<\\/script");
          const rwScript = (m: string, attrs: string, body: string): string => {
            const srcM = RW_SRC_RE.exec(attrs);
            const src = srcM ? String(srcM[1] ?? srcM[2] ?? srcM[3] ?? "") : "";
            if (src) {

              if (!/^blob:|^data:/i.test(src)) return m;
              const got = rwSync("GET", src, null);
              if (!got || got.status !== 200) return m;
              const post = rwSync("POST", engineOrigin + "/zl-rw/", got.text);
              if (!post || post.status !== 200) return m;
              return "<script>" + rwEsc(post.text) + "</script>";
            }
            const typeM = RW_TYPE_RE.exec(attrs);
            const type = typeM ? String(typeM[1] ?? typeM[2] ?? typeM[3] ?? "") : "";
            if (type && !/javascript/i.test(type)) return m;
            if (!body.trim()) return m;
            const post = rwSync("POST", engineOrigin + "/zl-rw/", body);
            if (!post || post.status !== 200) return m;
            return "<script" + attrs + ">" + rwEsc(post.text) + "</script>";
          };
          const isEngineRoute = (u: string): boolean =>
            u.startsWith("/zl/") || (!!engineOrigin && u.startsWith(engineOrigin + "/zl/"));
          let cssSeq = 0;
          const pickFetch = (): ((input: string, init?: RequestInit) => Promise<Response>) | null =>
            typeof fetch === "function"
              ? fetch
              : typeof w.fetch === "function"
                ? (w.fetch as (input: string, init?: RequestInit) => Promise<Response>)
                : null;
          const rwLink = (m: string, attrs: string, docRef: AnyRecord | null): string => {
            const relM = RW_REL_RE.exec(attrs);
            const rel = relM ? String(relM[1] ?? relM[2] ?? relM[3] ?? "") : "";
            if (!/\bstylesheet\b/i.test(rel)) return m;
            const hrefM = RW_HREF_RE.exec(attrs);
            const href = hrefM ? String(hrefM[1] ?? hrefM[2] ?? hrefM[3] ?? "").replace(/&amp;/g, "&") : "";
            if (!href || !isEngineRoute(href)) return m;
            const f = pickFetch();
            if (f) {
              const id = "__zl_css_" + (++cssSeq);
              try {
                const inlineCssAssets = async (css: string): Promise<string> => {
                  const re = /url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi;
                  const urls = new Set<string>();
                  let match: RegExpExecArray | null;
                  while ((match = re.exec(css)) !== null) {
                    if (isEngineRoute(match[2])) urls.add(match[2]);
                  }
                  if (urls.size === 0) return css;
                  const map = new Map<string, string>();
                  await Promise.all(
                    [...urls].map(async (u) => {
                      try {
                        const res = await f(u, { credentials: "include" });
                        if (!res || !res.ok || typeof res.arrayBuffer !== "function") return;
                        const buf = new Uint8Array(await res.arrayBuffer());
                        let bin = "";
                        for (let i = 0; i < buf.length; i += 0x8000) {
                          bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
                        }
                        const ct = (res.headers && res.headers.get("content-type")) || "application/octet-stream";
                        map.set(u, "data:" + ct.split(";")[0].trim() + ";base64," + btoa(bin));
                      } catch {
                      }
                    }),
                  );
                  if (map.size === 0) return css;
                  return css.replace(re, (full, _q, u) => (map.has(u) ? 'url("' + map.get(u) + '")' : full));
                };
                Promise.resolve(f(href, { credentials: "include" }))
                  .then((r) => (r && r.ok ? r.text() : ""))
                  .then((css) => (css ? inlineCssAssets(css) : ""))
                  .then((css) => {
                    if (!css) return;
                    const wd = w.document as AnyRecord | undefined;
                    const el =
                      (docRef && typeof docRef.getElementById === "function" ? (docRef.getElementById as (s: string) => AnyRecord | null)(id) : null) ||
                      (wd && typeof wd.getElementById === "function" ? (wd.getElementById as (s: string) => AnyRecord | null)(id) : null);
                    if (el) el.textContent = css;
                  })
                  .catch(() => {});
                return '<style id="' + id + '"></style>';
              } catch {
              }
            }
            const got = rwSync("GET", href, null);
            if (!got || got.status !== 200) return m;
            return "<style>" + got.text.replace(/<\/style/gi, "<\\/style") + "</style>";
          };
          const rwChunk = (chunk: string, docRef: AnyRecord | null): string => {
            try {
              let out = chunk.replace(RW_SCRIPT_RE, (m, attrs, body) => rwScript(m, String(attrs), String(body)));
              if (/<link\b/i.test(out)) {
                out = out.replace(RW_LINK_RE, (m, attrs) => rwLink(m, String(attrs), docRef));
              }
              return out;
            } catch {
              return chunk;
            }
          };
          const wrap = (orig: (...args: string[]) => void) => function (this: unknown, ...args: string[]) {
            let pre = "";
            if (!RW_PRELUDE_DONE.has(w)) {
              RW_PRELUDE_DONE.add(w);
              pre = RW_PRELUDE;
            }
            const body = rwChunk(args.join(""), this && typeof this === "object" ? (this as AnyRecord) : null);
            if (!pre) return orig.call(this, body);
            /* a written doctype must stay first or the page lands in quirks */
            const dt = /^\s*<!doctype[^>]*>/i.exec(body);
            const at = dt ? dt[0].length : 0;
            return orig.call(this, body.slice(0, at) + pre + body.slice(at));
          };
          proto.write = wrap(proto.write);
          if (typeof proto.writeln === "function") proto.writeln = wrap(proto.writeln);
        }
      }
    } catch {
    }

    try {
      const IFR = w.HTMLIFrameElement as AnyRecord | undefined;
      if (IFR) {
        let ing = false;
        for (const prop of ["contentWindow", "contentDocument"]) {
          const d = Object.getOwnPropertyDescriptor(IFR.prototype, prop);
          if (!d || !d.get || (d.get as AnyRecord).__zlRwArm) continue;
          const orig = d.get;
          const ng = function (this: AnyRecord) {
            const r = orig.call(this);
            if (!ing) {
              ing = true;
              try {

                guardChild(this);
              } catch {
              } finally {
                ing = false;
              }
            }
            return r;
          };
          const get = nativeGetter(prop, ng) ?? ng;
          (get as AnyRecord).__zlRwArm = true;
          Object.defineProperty(IFR.prototype, prop, {
            configurable: true,
            enumerable: true,
            get,
          });
        }
        installToString(w);
      }
    } catch {

    }
  };
  const iframeProto = (w.HTMLIFrameElement as { prototype?: object } | undefined)?.prototype;
  const frameProto = (w.HTMLFrameElement as { prototype?: object } | undefined)?.prototype;
  const etProto = (w.EventTarget as { prototype?: AnyRecord } | undefined)?.prototype;
  const nativeAddListener = typeof etProto?.addEventListener === "function" ? etProto.addEventListener : null;
  const nativeFrameDoc = iframeProto ? Object.getOwnPropertyDescriptor(iframeProto, "contentDocument")?.get : undefined;
  const nativeFrameWin = iframeProto ? Object.getOwnPropertyDescriptor(iframeProto, "contentWindow")?.get : undefined;
  const nativeFDoc = frameProto ? Object.getOwnPropertyDescriptor(frameProto, "contentDocument")?.get : undefined;
  const nativeFWin = frameProto ? Object.getOwnPropertyDescriptor(frameProto, "contentWindow")?.get : undefined;
  const readFrameProp = (el: AnyRecord, prop: "contentDocument" | "contentWindow"): AnyRecord | undefined => {
    if (iframeProto && Object.prototype.isPrototypeOf.call(iframeProto, el)) {
      const g = prop === "contentDocument" ? nativeFrameDoc : nativeFrameWin;
      if (g) return g.call(el) as AnyRecord | undefined;
    }
    if (frameProto && Object.prototype.isPrototypeOf.call(frameProto, el)) {
      const g = prop === "contentDocument" ? nativeFDoc : nativeFWin;
      if (g) return g.call(el) as AnyRecord | undefined;
    }
    return el[prop] as AnyRecord | undefined;
  };
  const guardChild = (el: AnyRecord): void => {
    const useNativeAdd = !!(nativeAddListener && etProto && Object.prototype.isPrototypeOf.call(etProto, el));
    if (!useNativeAdd && typeof el.addEventListener !== "function") return;
    if (!loadHooked.has(el)) {
      loadHooked.add(el);
      try {
        if (useNativeAdd) nativeAddListener.call(el, "load", () => guardChild(el));
        else el.addEventListener("load", () => guardChild(el));
      } catch {

      }
    }

    let doc: AnyRecord | undefined;
    try {
      doc = readFrameProp(el, "contentDocument");
    } catch {
      return;
    }
    const win = (doc?.defaultView ?? readFrameProp(el, "contentWindow")) as AnyRecord | undefined;
    if (win && pendingProxiedFrame(w, win)) return;
    try {
      if (isChallengePath(doc?.baseURI) || isChallengePath(win?.location?.href)) return;
      if (win) armRwRealm(win, engineOrigin);
    } catch {
    }
    if (!win || !doc || GUARDED_DOCS.has(doc)) return;
    try {
      if (win.__ZL || (win as Record<PropertyKey, unknown>)[Symbol.for("__zlVerbatim")]) return;
    } catch {
      return;
    }
    GUARDED_DOCS.add(doc);
    try {
      snapshotSurface(win);
      const opaque = opaqueSandboxed.has(el);
      hookSubcontext(w, win, opaque);
      applyNavGuard(win, String(doc.baseURI ?? loc), engineOrigin, undefined, true);

      let routePath: string | undefined;
      let parentNavq: string | null = null;
      try {

        const pu = new NativeURL(loc);
        routePath = pu.pathname;

        parentNavq = navqToken(pu.search);
      } catch {

      }
      applyReemit(win, routePath, parentNavq);

      if (win.__zlNoSw === 1 && !opaque) {
        safe(() => {
          const pFetch = w.fetch as ((input: unknown, init?: unknown) => Promise<Response>) | undefined;
          if (typeof pFetch === "function") {
            win.fetch = function (input: unknown, init?: unknown): Promise<Response> {
              if (typeof input === "string") {
                try {
                  const base = String(doc?.baseURI || (w.location as { href?: string } | undefined)?.href || engineOrigin);
                  input = new NativeURL(input, base).href;
                } catch {}
              }
              return pFetch.call(w, input, init);
            };
          }
          if (w.XMLHttpRequest) {
            win.XMLHttpRequest = w.XMLHttpRequest;
          }
          const nodeProto = (win.Node as { prototype?: AnyRecord } | undefined)?.prototype;
          if (nodeProto && !nodeProto.__zlNoSwBridge) {
            nodeProto.__zlNoSwBridge = 1;
            const origAppend = nodeProto.appendChild as ((this: AnyRecord, n: AnyRecord) => AnyRecord) | undefined;
            const origInsert = nodeProto.insertBefore as ((this: AnyRecord, n: AnyRecord, ref: AnyRecord | null) => AnyRecord) | undefined;
            const shouldBridgeScript = (rawSrc: string): boolean => {
              if (!rawSrc) return false;
              if (
                rawSrc.startsWith("/__zl_nav__/") ||
                rawSrc.startsWith("/j/") ||
                rawSrc.startsWith("/cdn-cgi/") ||
                rawSrc.startsWith("/zlsw/")
              ) {
                return true;
              }
              try {
                const u = new NativeURL(rawSrc, String(doc?.baseURI || engineOrigin));
                return (
                  u.origin === engineOrigin &&
                  (u.pathname.startsWith("/__zl_nav__/") ||
                    u.pathname.startsWith("/j/") ||
                    u.pathname.startsWith("/cdn-cgi/") ||
                    u.pathname.startsWith("/zlsw/"))
                );
              } catch {
                return false;
              }
            };
            const bridgeScript = (parentNode: AnyRecord, el: AnyRecord, ref: AnyRecord | null, isInsert: boolean): boolean => {
              if (!el || el.nodeName !== "SCRIPT" || typeof pFetch !== "function") return false;
              const rawSrc = String(el.getAttribute?.("src") || el.src || "");
              if (!shouldBridgeScript(rawSrc)) return false;
              pFetch
                .call(w, rawSrc)
                .then(async (r: Response) => {
                  if (!r.ok) throw new Error("HTTP " + r.status);
                  const code = await r.text();
                  try { el.removeAttribute?.("src"); } catch {}
                  el.textContent = code;
                  if (isInsert && origInsert) origInsert.call(parentNode, el, ref);
                  else if (origAppend) origAppend.call(parentNode, el);
                  try { el.dispatchEvent?.(new Event("load")); } catch {}
                })
                .catch(() => {
                  try { el.dispatchEvent?.(new Event("error")); } catch {}
                });
              return true;
            };
            if (typeof origAppend === "function") {
              nodeProto.appendChild = nativeFn(function (this: AnyRecord, node: AnyRecord): AnyRecord {
                if (bridgeScript(this, node, null, false)) return node;
                return origAppend.call(this, node);
              }, "appendChild", 1);
            }
            if (typeof origInsert === "function") {
              nodeProto.insertBefore = nativeFn(function (this: AnyRecord, node: AnyRecord, ref: AnyRecord | null): AnyRecord {
                if (bridgeScript(this, node, ref, true)) return node;
                return origInsert.call(this, node, ref);
              }, "insertBefore", 2);
            }
          }
        });
      }

      applySenderShim(win);

      if (site && !opaque) {
        const CP = "zl:" + site + ":";
        const cst = applyStorage(win, CP);
        applyIsolation(win, CP, cst);
        applyCookie(site, (doc as unknown) as Document);
      }
      presentSurface(win);
    } catch {
    }
  };
  safe(() => {
    Object.defineProperty(w, "__zlSub", {
      configurable: true,
      enumerable: false,
      value(child: AnyRecord) {
        try {
          const fe = child.frameElement as AnyRecord | null | undefined;
          const opaque = !!(fe && opaqueSandboxed.has(fe));
          hookSubcontext(w, child, opaque);
          if (fe) guardChild(fe);
        } catch {
        }
      },
    });
  });

  const nav = w.navigation as
    | { addEventListener(t: string, fn: (e: unknown) => void): void }
    | undefined;
  if (nav && typeof nav.addEventListener === "function") {
    const ndProto = (w.NavigationDestination as { prototype?: object } | undefined)?.prototype;
    const natDestUrlGet = ndProto
      ? Object.getOwnPropertyDescriptor(ndProto, "url")?.get
      : undefined;
    safe(() =>
      nav.addEventListener("navigate", (e) => {
        const ev = e as {
          cancelable?: boolean;
          defaultPrevented?: boolean;
          destination?: { url?: string; sameDocument?: boolean };
          formData?: FormData | null;
          preventDefault(): void;
        };
        if (!ev.cancelable || ev.destination?.sameDocument) return;

        if (ev.defaultPrevented) return;
        let rawUrl = "";
        if (ev.destination) {
          if (typeof natDestUrlGet === "function") {
            try { rawUrl = String(natDestUrlGet.call(ev.destination) ?? ""); }
            catch { rawUrl = String(ev.destination.url ?? ""); }
          } else {
            rawUrl = String(ev.destination.url ?? "");
          }
        }
        const dest = destAbs(rawUrl);
        if (dest === null) return;
        ev.preventDefault();

        mintRoute(dest, true).then((route) => {
          const target = route ?? navEncode(dest);
          if (!ev.formData) {
            (w.location as { href: string }).href = target;
            return;
          }
          const f = (w.document as Document).createElement("form") as HTMLFormElement;
          f.method = "POST";

          if (FORM_SET) FORM_SET.call(f, "action", target);
          else f.action = target;
          f.style.display = "none";

          for (const [k, v] of (ev.formData as FormData).entries()) {
            const i = (w.document as Document).createElement("input") as HTMLInputElement;
            i.type = "hidden";
            i.name = k;
            i.value = typeof v === "string" ? v : v.name;
            f.appendChild(i);
          }
          (w.document as Document).body.appendChild(f);
          f.submit();
          f.remove();
        });
      }),
    );
  }

  const F = w.HTMLFormElement as AnyRecord;
  if (F) {
    for (const m of ["submit", "requestSubmit"]) {
      const O = F.prototype[m];
      if (typeof O !== "function") continue;
      safe(() => {
        F.prototype[m] = function (this: AnyRecord) {
          const a = String(this.action);
          const r = rewire(a);
          if (r !== a) this.setAttribute("action", r);
          return O.apply(this, arguments);
        };
      });
    }
  }

  const D = w.document as Document | undefined;
  /* never shadow the realm getter. vloc owns referrer on
     Document.prototype; only install a fallback when nothing owns it yet,
     and fall back to the instance on realms without a Document binding. */
  if (D) {
    const dproto = Object.getPrototypeOf(D) as object | null;
    const taken =
      (dproto !== null && Object.hasOwn(dproto, "referrer")) ||
      Object.hasOwn(D, "referrer");
    if (!taken) {
      const getReferrer = (): string => {
        try {
          if (w.parent !== w) {
            const pvo = (w.parent as unknown as AnyRecord).__zlVO;
            if (typeof pvo === "string" && pvo) return pvo + "/";
          }
        } catch {  }
        return "";
      };
      const target = ((w.Document as { prototype?: object } | undefined)?.prototype ?? D) as object;
      safe(() => Object.defineProperty(target, "referrer", { configurable: true, get: getReferrer }));
    }
  }

  const MO = w.MutationObserver as
    | (new (cb: (muts: Array<{ type: string; addedNodes: ArrayLike<AnyRecord> }>) => void) => {
        observe(t: AnyRecord, o: AnyRecord): void;
      })
    | undefined;
  const elProto = (w.Element as { prototype?: AnyRecord } | undefined)?.prototype;
  const nativeGetAttr =
    typeof elProto?.getAttribute === "function"
      ? (elProto.getAttribute as (this: AnyRecord, n: string) => string | null)
      : null;
  if (D && MO && (D.documentElement || childRealm)) {
    const rewired = (el: AnyRecord): void => {
      const tag = String(el.tagName ?? "").toUpperCase();
      if (tag !== "IFRAME" && tag !== "FRAME") return;
      const getAttr = (n: string): string | null =>
        nativeGetAttr && elProto && Object.prototype.isPrototypeOf.call(elProto, el)
          ? nativeGetAttr.call(el, n)
          : typeof el.getAttribute === "function"
            ? el.getAttribute(n)
            : null;
      const attr = (n: string, xf: (s: string) => string): void => {
        const s = getAttr(n);
        if (typeof s !== "string" || !s) return;
        const r = xf(s);
        if (r !== s && typeof el.setAttribute === "function") el.setAttribute(n, r);
      };

      {
        const s0 = getAttr("src");
        if (typeof s0 === "string" && s0 && typeof el.setAttribute === "function") {
          const d = destAbs(s0);
          if (d !== null) {
            deferFrame(el);
            el.setAttribute("src", "");
            mintRoute(d, true).then((route) => {
              deferredFrames.delete(el);
              try {
                if (getAttr("src") === "") el.setAttribute("src", route ?? navEncode(d));
              } catch {
              }
            });
          }
        }
      }

      if (tag === "IFRAME") {
        attr("sandbox", (s) => ensureSwSandbox(s, el));
        attr("srcdoc", (s) => rewireSrcdoc(s, el));
      }

      guardChild(el);
    };
    const isChildRealm = childRealm;
    const scanRoot = (root: AnyRecord): void => {
      if (!root || typeof root.querySelectorAll !== "function") return;
      const frames = root.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
      for (let i = 0; i < frames.length; i++) rewired(frames[i]);
    };
    const scan = (n: AnyRecord): void => {
      if (!n || n.nodeType !== 1) return;
      rewired(n);
      if (n.childElementCount !== 0) scanRoot(n);
    };
    let obs: { observe(t: AnyRecord, o: AnyRecord): void } | null = null;
    safe(() => {
      if (isChildRealm) {
        // Avoid reading addedNodes from parent realm: touching a freshly parsed
        // child DOM node (e.g. <body>) from parent realm binds its V8 wrapper to
        // parent.HTMLElement.prototype, breaking child instanceof checks.
        let scanQueued = false;
        const scheduleScan = (): void => {
          if (scanQueued) return;
          scanQueued = true;
          const run = () => {
            scanQueued = false;
            if (typeof D.getElementsByTagName === "function" && D.getElementsByTagName("iframe").length === 0 && D.getElementsByTagName("frame").length === 0) return;
            scanRoot(D as unknown as AnyRecord);
          };
          if (typeof queueMicrotask === "function") queueMicrotask(run);
          else run();
        };
        obs = new MO(scheduleScan);
        obs.observe(D as unknown as AnyRecord, { childList: true, subtree: true });
      } else {
        obs = new MO((muts) => {
          for (const m of muts) {
            if (m.type !== "childList") continue;
            for (let i = 0; i < m.addedNodes.length; i++) scan(m.addedNodes[i]);
          }
        });
        obs.observe(D.documentElement as unknown as AnyRecord, { childList: true, subtree: true });
      }
    });

    const ES = w.Element as AnyRecord | undefined;
    const OAS = ES && ES.prototype && ES.prototype.attachShadow;
    if (typeof OAS === "function" && !(OAS as AnyRecord).__zlShadow) {
      safe(() => {
        (ES as AnyRecord).prototype.attachShadow = function (this: AnyRecord, init: AnyRecord) {
          const root = OAS.call(this, init);
          if (root) {
            recordShadowRoot(w, root);
            if (isChildRealm) safe(() => new MO((recs: Array<{ addedNodes?: ArrayLike<AnyRecord> }>) => {
              for (let r = 0; r < recs.length; r++) {
                const added = recs[r]?.addedNodes;
                if (!added) continue;
                for (let k = 0; k < added.length; k++) {
                  const n = added[k];
                  if (!n || n.nodeType !== 1) continue;
                  const tag = String(n.tagName || "").toUpperCase();
                  if (tag === "IFRAME" || tag === "FRAME") guardChild(n);
                  else if (n.childElementCount) scanRoot(n);
                }
              }
            }).observe(root, { childList: true, subtree: true }));
            else obs?.observe(root, { childList: true, subtree: true });
          }
          return root;
        };
        ((ES as AnyRecord).prototype.attachShadow as AnyRecord).__zlShadow = true;
      });
    }

    if (typeof D.querySelectorAll === "function") {
      const frames = D.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
      for (let i = 0; i < frames.length; i++) guardChild(frames[i]);
    }

    if (!isChildRealm && typeof D.querySelectorAll === "function") {
      let elsLeft = SWEEP_MAX_ELEMENTS;
      let rootsLeft = SWEEP_MAX_ROOTS;
      const seen = new Set<AnyRecord>();
      const sweepRoot = (root: AnyRecord): void => {
        if (typeof root.querySelectorAll !== "function") return;
        const frames = root.querySelectorAll("iframe,frame") as ArrayLike<AnyRecord>;
        for (let i = 0; i < frames.length; i++) rewired(frames[i]);
        const all = root.querySelectorAll("*") as ArrayLike<AnyRecord>;
        for (let i = 0; i < all.length; i++) {
          if (elsLeft <= 0 || rootsLeft <= 0) return;
          elsLeft--;
          const inner = all[i].shadowRoot;
          if (!inner || typeof inner !== "object" || seen.has(inner)) continue;
          seen.add(inner);
          rootsLeft--;
          recordShadowRoot(w, inner);
          safe(() => obs?.observe(inner, { childList: true, subtree: true }));
          sweepRoot(inner);
        }
      };
      const runInitialSweep = (): void => {
        try {
          const all = D.querySelectorAll("*") as ArrayLike<AnyRecord>;
          for (let i = 0; i < all.length; i++) {
            if (elsLeft <= 0 || rootsLeft <= 0) break;
            elsLeft--;
            const root = all[i].shadowRoot;
            if (!root || typeof root !== "object" || seen.has(root)) continue;
            seen.add(root);
            rootsLeft--;
            recordShadowRoot(w, root);
            safe(() => obs?.observe(root, { childList: true, subtree: true }));
            sweepRoot(root);
          }
        } catch {
        }
      };
      const ric = (w as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
      if (typeof ric === "function") {
        safe(() => ric(runInitialSweep, { timeout: 250 }));
      } else {
        setTimeout(runInitialSweep, 0);
      }
    }
  }

  safe(() => armRwRealm(w as unknown as AnyRecord, engineOrigin));
  if (!(w.__ZL as { turn?: unknown } | undefined)?.turn) {
    delete w.RTCPeerConnection;
    delete w.webkitRTCPeerConnection;
  }
}
