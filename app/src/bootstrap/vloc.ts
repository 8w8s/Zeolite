import { b64uDecodeText, decodePath } from "../codec";
import { NAVP } from "./navguard";
import { NativeURL, anchorVirtual } from "./anchorshim";
import { swc, swOn } from "./siteid";
import { nativeFn, nativeGetter, markNative } from "./native";
import { engineSessionStorage, type EngineStore } from "./storage";

const NAVH = "/__zl_navh__";

const NAVQ = "zlNavh";

const escapeLeading = (p: string): string =>
  p.replace(/^(\/)(\/+)/, (_s: string, one: string, rest: string) => one + "%2F".repeat(rest.length));
const restoreLeading = (p: string): string =>
  p.replace(/^\/((?:%2F)+)/, (_all: string, run: string) => "/" + "/".repeat(run.length / 3));

function navqStrip(search: string): [string, string] | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") return null;
  const parts = raw.split("&");
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(NAVQ + "=")) {
      const rest = parts.slice(0, i).concat(parts.slice(i + 1));
      return [parts[i].slice(NAVQ.length + 1), rest.length > 0 ? "?" + rest.join("&") : ""];
    }
  }
  return null;
}

type AncestorOriginsList = {
  readonly length: number;
  readonly [index: number]: string;
  item(i: number): string | null;
  contains(s: string): boolean;
  [Symbol.iterator](): Iterator<string>;
};

const makeAncestorOrigins = (items: readonly string[]): AncestorOriginsList => {
  const DSL = (globalThis as { DOMStringList?: { prototype: object } }).DOMStringList;
  const o = (DSL ? Object.create(DSL.prototype) : {}) as Record<PropertyKey, unknown>;
  const def = (k: PropertyKey, v: unknown, enumerable = false): void => {
    Object.defineProperty(o, k, { value: v, enumerable, configurable: false, writable: false });
  };
  for (let i = 0; i < items.length; i++) def(i, items[i], true);
  const lg = nativeGetter("length", () => items.length);
  if (lg) Object.defineProperty(o, "length", { get: lg, enumerable: false, configurable: false });
  else def("length", items.length);
  def("item", nativeFn(function item(index: number): string | null {
    const i = Number(index);
    return Number.isInteger(i) && i >= 0 && i < items.length ? items[i] : null;
  }, "item", 1));
  def("contains", nativeFn(function contains(s: string): boolean {
    return items.indexOf(String(s)) >= 0;
  }, "contains", 1));
  def(Symbol.iterator, nativeFn(function values(): Iterator<string> {
    let i = 0;
    return {
      next: () => i < items.length
        ? { done: false as const, value: items[i++] }
        : { done: true as const, value: undefined },
    };
  }, "values", 0));
  return Object.freeze(o) as unknown as AncestorOriginsList;
};

const EMPTY_ANCESTOR_ORIGINS = makeAncestorOrigins([]);

const ancestorOriginsFor = (w: Record<string, unknown>): (() => AncestorOriginsList) => {
  let cacheKey = "";
  let cacheVal: AncestorOriginsList = EMPTY_ANCESTOR_ORIGINS;
  return (): AncestorOriginsList => {
    const out: string[] = [];
    let curWin: Record<string, unknown> = w;
    const seen = new Set<unknown>([w]);
    const seenZl = new Set<unknown>();
    try {
      if (w.__zl !== undefined) seenZl.add(w.__zl);
    } catch {}
    for (;;) {
      let p: Record<string, unknown> | undefined;
      try { p = curWin.parent as Record<string, unknown> | undefined; } catch { break; }
      if (!p || typeof p !== "object" || (p as object) === (curWin as object) || seen.has(p)) break;
      let hasZl = false;
      try { hasZl = "__zl" in p; } catch { break; }
      if (!hasZl) break;
      seen.add(p);
      let pZl: unknown = undefined;
      try { pZl = p.__zl; } catch {}
      if (pZl !== undefined && seenZl.has(pZl)) {
        curWin = p;
        continue;
      }
      if (pZl !== undefined) seenZl.add(pZl);
      let ao: string | null = null;
      try {
        const pvo = p.__zlVO;
        if (typeof pvo === "string" && pvo) ao = pvo;
        else {
          const pz = pZl as { origin?: unknown } | undefined;
          if (pz && typeof pz.origin === "string" && pz.origin) ao = pz.origin;
        }
      } catch {
      }
      if (ao) out.push(ao);
      curWin = p;
    }
    if (out.length === 0) return EMPTY_ANCESTOR_ORIGINS;
    const key = out.join("\0");
    if (key !== cacheKey) {
      cacheKey = key;
      cacheVal = makeAncestorOrigins(out);
    }
    return cacheVal;
  };
};

let vlocHook: ((virt: string) => void) | null = null;

/* A page's own absolute URLs (a router that builds full hrefs, a
   location.replace with the whole https URL) cannot be mapped here on our own:
   the shim never learns the real site origin by design. embedsync gets it from
   the embedder handshake and hands it over, so such a URL maps to its virtual
   path instead of falling through to a native call that throws SecurityError
   and drops the move without a trace. */
let siteOriginEnv = "";

export function setVlocSiteOrigin(o: string): void {
  siteOriginEnv = typeof o === "string" ? o : "";
}

export function onVlocChange(cb: (virt: string) => void): void {
  vlocHook = cb;
}

const moved = (v: string): void => {
  try {
    if (vlocHook) vlocHook(v);
  } catch {

  }
};

type NativeLoc = {
  href: string;
  origin: string;
  hash: string;
  assign(u: string): void;
  replace(u: string): void;
  reload(): void;
};
type Hist = {
  pushState(s: unknown, t: string, u?: string | null): void;
  replaceState(s: unknown, t: string, u?: string | null): void;
};

interface ReloadGuardEntry {
  v: string;
  t: number;
  n: number;
}

export const RELOAD_GUARD_WINDOW_MS = 60_000;

const RGK = "zl:reload-guard-v2";

/* one record for every reload guard on the page. The native
   Location.prototype shim and the virtual location used to keep three separate
   keys (zl:reload-guard, zl:page-reload, zl:reload-guard-v2) with three
   windows, so a reload loop could hop from one guard to the next and never be
   seen by either. The entry now carries who recorded it. */
type ReloadGuardSource = "boot" | "page" | "self";

interface ReloadGuardRecord extends ReloadGuardEntry {
  s: ReloadGuardSource;
}

function readReloadGuard(store: EngineStore | undefined): ReloadGuardRecord | null {
  try {
    const raw = store?.getItem(RGK) ?? "";
    if (!raw) return null;
    const o = JSON.parse(raw) as { v?: unknown; t?: unknown; n?: unknown; s?: unknown };
    if (typeof o.v !== "string" || typeof o.t !== "number") return null;
    const src = o.s === "boot" || o.s === "self" ? o.s : "page";
    return { v: o.v, t: o.t, n: typeof o.n === "number" ? o.n : 0, s: src };
  } catch {
    return null;
  }
}

function writeReloadGuard(
  store: EngineStore | undefined,
  e: ReloadGuardEntry,
  s: ReloadGuardSource,
): void {
  try {
    store?.setItem(RGK, JSON.stringify({ v: e.v, t: e.t, n: e.n, s }));
  } catch {  }
}

/* a boot record only arms the engine self-reload pause; it must never refuse
   the first page reload, which happens seconds after load */
function guardedBy(rec: ReloadGuardRecord | null): ReloadGuardEntry | null {
  return rec !== null && rec.s !== "boot" ? rec : null;
}

/* an engine initiated repeat of the same URL is paused for a short window: it
   fires right after a load, and a long block would hang a post update reload */
const RELOAD_GUARD_SELF_PAUSE_MS = 15_000;

export function reloadGuardVerdict(
  prev: ReloadGuardEntry | null,
  url: string,
  now: number,
  windowMs: number = RELOAD_GUARD_WINDOW_MS,
): { allow: boolean; next: ReloadGuardEntry } {
  return prev !== null && prev.v === url && now - prev.t >= 0 && now - prev.t < windowMs
    ? { allow: false, next: { v: url, t: prev.t, n: prev.n + 1 } }
    : { allow: true, next: { v: url, t: now, n: 0 } };
}

export function installReloadGuard(w: Record<string, unknown>): boolean {
  const win = w as {
    Location?: { prototype?: object };
    location?: { href?: string };
    __zl?: { pathname: string; search: string; hash: string };
    __zlSelfReload?: unknown;
    __zlReloadGuarded?: unknown;
  };
  try {
    const proto = win.Location?.prototype;
    if (!proto) return false;
    if (win.__zlReloadGuarded === true) return true;
    const desc = Object.getOwnPropertyDescriptor(proto, "reload");
    const orig =
      desc && typeof desc.value === "function" ? (desc.value as (this: unknown) => void) : null;
    if (!orig) return false;
    const store = engineSessionStorage(w);
    const read = (): ReloadGuardRecord | null => readReloadGuard(store);
    const write = (e: ReloadGuardEntry): void => writeReloadGuard(store, e, "page");
    const tell = tellPageReload;
    Object.defineProperty(proto, "reload", {
      configurable: true,
      enumerable: desc ? desc.enumerable : false,
      writable: true,
      value: nativeFn(function (this: unknown): void {
        if (win.__zlSelfReload === true) {
          try {
            delete win.__zlSelfReload;
          } catch {

          }
          orig.call(this);
          return;
        }
        const z = win.__zl;
        const url = z ? z.pathname + z.search + z.hash : String(win.location?.href ?? "");
        const verdict = reloadGuardVerdict(guardedBy(read()), url, Date.now());
        write(verdict.next);
        if (!verdict.allow) {
          tell(url, verdict.next.n, false);
          try {
            console.warn("[zl] page reload of an unchanged URL refused: " + url);
          } catch {

          }
          return;
        }
        tell(url, 0, true);
        orig.call(this);
      }, "reload", 0),
    });
    Object.defineProperty(w, "__zlReloadGuarded", { value: true, configurable: true });
    return true;
  } catch {
    return false;
  }
}

function tellPageReload(url: string, n: number, allowed: boolean): void {
  try {
    swc()?.postMessage({
      type: "zl:pageReload",
      url,
      n,
      allowed,
      st: allowed ? "" : String(new Error().stack ?? "").slice(0, 600),
    });
  } catch {  }
}

export function applyVloc(w: Record<string, unknown>, vpath?: string, originMode?: "virtual", cleanRoutes?: boolean): void {
  const vAncestorOrigins = ancestorOriginsFor(w);
  const nat = w.location as NativeLoc | undefined;
  if (!nat) return;
  if (w.__zl && !((w.__zl as { __zlAbout?: number }).__zlAbout === 1 && !String(nat.href).startsWith("about:"))) return;
  const hist = w.history as Hist | undefined;
  let natUrl: URL;
  try {
    natUrl = new NativeURL(nat.href);
  } catch {
    return;
  }

  // Seed __zlVO synchronously before postmsg bundle loads.
  if (originMode === "virtual" && (typeof w.__zlVO !== "string" || !w.__zlVO)) {
    const zl = w.__ZL as { voSeed?: unknown } | undefined;
    if (zl && typeof zl.voSeed === "string" && zl.voSeed.startsWith("/j/")) {
      const raw = zl.voSeed.slice(3).split(/[/?#]/)[0].replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
      try {
        const dec = atob(raw.padEnd(Math.ceil(raw.length / 4) * 4, "="));
        const u = new NativeURL(dec);
        if (/^https?:$/.test(u.protocol) && u.origin !== natUrl.origin) {
          Object.defineProperty(w, "__zlVO", { value: u.origin, configurable: true });
          try { delete zl.voSeed; } catch {}
        }
      } catch {}
    }
  }

  if (natUrl.protocol === "about:") {
    const liveAboutUrl = (): URL => {
      try {
        const u = new NativeURL(nat.href);
        if (u.protocol !== "about:" && originMode === "virtual") {
          const pzl = (w.parent as { __zl?: { href?: string } } | undefined)?.__zl?.href;
          if (typeof pzl === "string" && /^https?:\/\//.test(pzl)) {
            return new NativeURL(pzl);
          }
          const m = w.__zlVO;
          if (typeof m === "string" && /^https?:\/\//.test(m)) {
            const vo = new NativeURL(m);
            if (/^https?:$/.test(u.protocol)) {
              return new NativeURL(u.pathname + u.search + u.hash, vo.origin);
            }
          }
        }
        return u;
      } catch {
        return natUrl;
      }
    };
    const zlAbout = {
      get href(): string {
        return liveAboutUrl().href;
      },
      get baseURI(): string {
        return liveAboutUrl().href;
      },
      get pathname(): string {
        return liveAboutUrl().pathname;
      },
      set pathname(v: string) {
        try {
          (nat as unknown as { pathname?: string }).pathname = v;
        } catch {
        }
      },
      get search(): string {
        return liveAboutUrl().search;
      },
      get hash(): string {
        return liveAboutUrl().hash;
      },
      set hash(v: string) {
        try {
          (nat as { hash: string }).hash = v;
        } catch {
        }
      },
      get origin(): string {
        return liveAboutUrl().origin;
      },
      get protocol(): string {
        return liveAboutUrl().protocol;
      },
      get host(): string {
        return liveAboutUrl().host;
      },
      get hostname(): string {
        return liveAboutUrl().hostname;
      },
      get port(): string {
        return liveAboutUrl().port;
      },
      get ancestorOrigins(): AncestorOriginsList {
        return vAncestorOrigins();
      },
      assign(u: string): void {
        nat.assign(String(u));
      },
      replace(u: string): void {
        nat.replace(String(u));
      },
      reload(): void {
        nat.reload();
      },
      toString(): string {
        return liveAboutUrl().href;
      },
    };
    Object.defineProperty(zlAbout, "__zlAbout", { value: 1, configurable: true });
    try {
      Object.defineProperty(w, "__zl", { value: zlAbout, configurable: true });
    } catch {
    }
    if (originMode === "virtual") {
      try {
        const d = w.document as Document | undefined;
        let dp = d ? (Object.getPrototypeOf(d) as object | null) : null;
        for (const key of ["URL", "documentURI", "baseURI"] as const) {
          for (let p = dp, i = 0; p && i < 4; i++) {
            const desc = Object.getOwnPropertyDescriptor(p, key);
            if (desc && typeof desc.get === "function") {
              const orig = desc.get;
              const impl = function (this: unknown): string {
                const raw = String(orig.call(this));
                if (raw.startsWith("about:")) return raw;
                const szl = (w as { __zl?: { href?: string } }).__zl?.href;
                if (typeof szl === "string" && /^https?:\/\//.test(szl)) return szl;
                try {
                  const u = new NativeURL(raw);
                  const m = w.__zlVO;
                  if (/^https?:$/.test(u.protocol) && typeof m === "string" && /^https?:\/\//.test(m)) {
                    const vo = new NativeURL(m).origin;
                    const prelIdx = u.pathname.indexOf("/__zl_prel__/");
                    if (prelIdx >= 0) {
                      const dec = decodeURIComponent(u.pathname.slice(prelIdx + 13));
                      if (dec.startsWith("/")) return vo + dec + u.search + u.hash;
                    }
                    return new NativeURL(u.pathname + u.search + u.hash, vo).href;
                  }
                } catch {}
                const pzl = (w.parent as { __zl?: { href?: string } } | undefined)?.__zl?.href;
                if (typeof pzl === "string" && /^https?:\/\//.test(pzl)) return pzl;
                return raw;
              };
              Object.defineProperty(p, key, {
                configurable: true,
                enumerable: desc.enumerable,
                get: nativeGetter(key, impl) ?? impl,
              });
              break;
            }
            p = Object.getPrototypeOf(p) as object | null;
          }
        }
        for (let p = dp, i = 0; p && i < 4; i++) {
          const desc = Object.getOwnPropertyDescriptor(p, "domain");
          if (desc && typeof desc.get === "function") {
            const orig = desc.get;
            const impl = function (this: unknown): string {
              const m = w.__zlVO;
              if (typeof m === "string" && /^https?:\/\//.test(m)) {
                try { return new NativeURL(m).hostname; } catch {}
              }
              return String(orig.call(this));
            };
            Object.defineProperty(p, "domain", {
              configurable: true,
              enumerable: desc.enumerable,
              get: nativeGetter("domain", impl) ?? impl,
              set: desc.set,
            });
            break;
          }
          p = Object.getPrototypeOf(p) as object | null;
        }
      } catch {
      }
    }
    return;
  }
  const navq = navqStrip(natUrl.search);
  const navpCut = natUrl.pathname.indexOf(NAVP);
  const entry =
    navpCut > 0 ? natUrl.pathname.slice(0, navpCut) : natUrl.pathname;

  if (entry.length < 2 && navq === null && !cleanRoutes) return;
  const origin = natUrl.origin;

  let cachedVoStr = "";
  let cachedVoUrl: URL | null = null;
  const voUrl = (): URL | null => {
    if (originMode !== "virtual") return null;
    const m = w.__zlVO;
    if (typeof m !== "string" || m === "") return null;
    if (m === cachedVoStr) return cachedVoUrl;
    cachedVoStr = m;
    try {
      const u = new NativeURL(m);
      cachedVoUrl = /^https?:$/.test(u.protocol) ? u : null;
    } catch {
      cachedVoUrl = null;
    }
    return cachedVoUrl;
  };
  const vOrigin = (): string => voUrl()?.origin ?? origin;
  /* one owner for referrer: an unsolicited top-level navigation has none,
     a proxied subframe names the parent's virtual origin. */
  const vReferrer = (): string => {
    try {
      if (w.parent !== w) {
        const pvo = (w.parent as unknown as { __zlVO?: unknown }).__zlVO;
        if (typeof pvo === "string" && pvo) return pvo + "/";
      }
    } catch {

    }
    return "";
  };

  const fromNative = (u: URL): string | null => {
    const pn = u.pathname;

    const qs = navqStrip(u.search);
    if (qs !== null && !pn.startsWith(NAVH + "/") && pn.indexOf(NAVP + "/") < 0) {

      return restoreLeading(pn) + qs[1] + u.hash;
    }
    if (pn.startsWith(NAVH + "/")) {
      const tail = pn.slice(NAVH.length + 1);
      const slash = tail.indexOf("/");
      const rest = slash < 0 ? "/" : tail.slice(slash);

      const tcut = rest.indexOf(NAVP);
      if (tcut >= 0) {
        try {
          const seg = rest.slice(tcut + NAVP.length);
          let d = decodeURIComponent(
            (seg.startsWith("/") ? seg.slice(1) : seg).split("#")[0],
          );
          if (d.charAt(0) === "/") {

            const emb = d.indexOf(NAVP);
            if (emb >= 0) d = d.slice(0, emb);
            return u.hash ? d.split("#")[0] + u.hash : d;
          }
        } catch {
        }
      }

      return restoreLeading(rest) + u.search + u.hash;
    }
    const cut = pn.indexOf(NAVP + "/");
    if (cut > 0) {
      let d: string;
      try {
        d = decodeURIComponent(pn.slice(cut + NAVP.length + 1));
      } catch {
        return null;
      }
      if (d.charAt(0) !== "/") return null;

      const emb = d.indexOf(NAVP);
      if (emb >= 0) d = d.slice(0, emb);

      return u.hash ? d.split("#")[0] + u.hash : d;
    }
    if (cleanRoutes && navq === null) {
      return restoreLeading(pn) + u.search + u.hash;
    }
    return null;
  };

  let cur =
    typeof vpath === "string" && vpath.startsWith("/")
      ? vpath
      : fromNative(natUrl) ?? natUrl.pathname + natUrl.search + natUrl.hash;

  if (typeof vpath === "string" && vpath.startsWith("/") && !vpath.includes("#") && natUrl.hash) {
    cur = cur.split("#")[0] + natUrl.hash;
  }
  const initialBase = typeof vpath === "string" && vpath.startsWith("/") ? cur.split("#")[0] : null;

  const toVirtual = (v: string): string | null => {
    const s = String(v);
    if (s === "") return null;
    if (s.charAt(0) === "#") return cur.split("#")[0] + s;
    let u: URL;
    try {
      u = new NativeURL(s, "http://v" + cur);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(u.protocol)) return null;

    const lead = s.replace(/^[\u0000-\u0020]+/, "");
    if (/^[a-z][a-z0-9+.-]*:/i.test(lead) || /^[\\/][\\/]/.test(lead)) {
      if (siteOriginEnv !== "" && u.origin === siteOriginEnv) {
        return u.pathname + u.search + u.hash;
      }
      if (u.origin !== origin && u.origin !== vOrigin()) return null;
    }

    if (u.pathname.startsWith("/zl/") || u.pathname.startsWith("/__zl_nav__/")) {
      const dec = anchorVirtual(u.pathname + u.search + u.hash);
      if (dec) {
        try {
          const du = new NativeURL(dec);
          if (du.origin === vOrigin() || (siteOriginEnv !== "" && du.origin === siteOriginEnv)) {
            return du.pathname + du.search + du.hash;
          }
        } catch {}
      }
    }

    if (
      u.pathname.startsWith(NAVH + "/") ||
      u.pathname.indexOf(NAVP + "/") > 0 ||
      navqStrip(u.search) !== null
    ) {
      try {
        const dec = fromNative(new NativeURL("http://v" + u.pathname + u.search + u.hash));
        if (dec !== null) return dec;
      } catch {
      }
    }
    return u.pathname + u.search + u.hash;
  };

  const anchor = (virt: string): string => {
    if (navq === null && !cleanRoutes) return entry + NAVP + "/" + encodeURIComponent(virt);
    if (navq === null) {

      const hashCut0 = virt.indexOf("#");
      const base0 = hashCut0 >= 0 ? virt.slice(0, hashCut0) : virt;
      const hash0 = hashCut0 >= 0 ? virt.slice(hashCut0) : "";
      const qCut0 = base0.indexOf("?");
      const path0 = qCut0 >= 0 ? base0.slice(0, qCut0) : base0;
      let query0 = qCut0 >= 0 ? base0.slice(qCut0) : "";
      for (let strip = navqStrip(query0); strip !== null; strip = navqStrip(query0)) {
        query0 = strip[1];
      }
      const clean = escapeLeading(path0) + query0 + hash0;
      try {

        swc()?.postMessage({ type: "zl:navRecord", url: clean });
      } catch {  }
      return clean;
    }
    const hashCut = virt.indexOf("#");
    const base = hashCut >= 0 ? virt.slice(0, hashCut) : virt;
    const hash = hashCut >= 0 ? virt.slice(hashCut) : "";

    const qCut = base.indexOf("?");
    const path = qCut >= 0 ? base.slice(0, qCut) : base;

    let query = qCut >= 0 ? base.slice(qCut) : "";
    for (let strip = navqStrip(query); strip !== null; strip = navqStrip(query)) {
      query = strip[1];
    }
    return escapeLeading(path) + query + (query ? "&" : "?") + NAVQ + "=" + navq[0] + hash;
  };

  let servedVbase: string | null = null;
  let servedHrefRaw: string | null = null;
  const firstBaseHref = (): string | null => {
    try {
      const doc = w.document as Document | undefined;
      if (!doc) return null;
      if (typeof doc.querySelector === "function") {
        const el = doc.querySelector("base[href]");
        const h = el?.getAttribute("href");
        return h || null;
      }
      if (typeof doc.querySelectorAll !== "function") return null;
      for (const el of doc.querySelectorAll("base")) {
        const h = el.getAttribute("href");
        if (h) return h;
      }
    } catch {
    }
    return null;
  };

  const resolveBase = (raw: string): string => {
    const s = String(raw);
    let u: URL;
    try {
      u = new NativeURL(s, "http://v" + cur);
    } catch {
      return cur;
    }
    const lead = s.replace(/^[\u0000-\u0020]+/, "");
    if (
      (/^[a-z][a-z0-9+.-]*:/i.test(lead) || /^[\\/][\\/]/.test(lead)) &&
      u.origin !== origin
    ) {
      return s;
    }
    if (u.pathname.startsWith("/zl/") || u.pathname.startsWith("/__zl_nav__/")) {
      const dec = anchorVirtual(u.pathname + u.search + u.hash);
      if (dec) {
        try {
          const du = new NativeURL(dec);
          if (du.origin === vOrigin() || (siteOriginEnv !== "" && du.origin === siteOriginEnv)) {
            return du.pathname + du.search + du.hash;
          }
          return dec;
        } catch {}
      }
    }
    if (u.pathname.startsWith(NAVH + "/") || u.pathname.indexOf(NAVP + "/") > 0) {
      try {
        const dec = fromNative(
          new NativeURL("http://v" + u.pathname + u.search + u.hash),
        );
        if (dec !== null) return dec;
      } catch {
      }
    }
    return u.pathname + u.search + u.hash;
  };
  const vbaseOf = (): string => {
    try {
      const raw = firstBaseHref();
      if (raw === null) return vOrigin() + cur;
      if (servedVbase !== null) {
        if (servedHrefRaw === null) servedHrefRaw = raw;
        if (raw === servedHrefRaw) return vOrigin() + servedVbase;
      }
      const resolved = resolveBase(raw);

      if (/^[a-z][a-z0-9+.-]*:/i.test(resolved)) return resolved;
      return vOrigin() + resolved;
    } catch {
      return vOrigin() + cur;
    }
  };
  try {
    swOn(w, "message", (ev: MessageEvent) => {
      const d = ev.data as { type?: unknown; vbase?: unknown } | null;
      if (!d || d.type !== "zl:vbase") return;
      const vb = d.vbase;
      if (typeof vb === "string" && vb.startsWith("/")) servedVbase = vb;
      if (servedHrefRaw === null && firstBaseHref() !== null) {
        servedHrefRaw = firstBaseHref();
      }
    });
  } catch {
  }

  const go = (v: string, replace: boolean): void => {
    const s = String(v);
    if (s === "") return;
    if (s.charAt(0) === "#") {

      try {
        if (replace) nat.replace(s);
        else (nat as { hash: string }).hash = s;
      } catch {
      }
      return;
    }
    const virt = toVirtual(s);
    if (virt === null) {

      if (replace) nat.replace(s);
      else nat.assign(s);
      return;
    }
    const t = anchor(virt);
    if (replace) nat.replace(t);
    else nat.assign(t);
  };

  if (hist) {
    const HP = (w as { History?: { prototype?: Record<string, unknown> } }).History?.prototype;
    for (const m of ["pushState", "replaceState"] as const) {
      const holder = HP && Object.prototype.hasOwnProperty.call(HP, m) && typeof HP[m] === "function"
        ? HP
        : (hist as unknown as Record<string, unknown>);
      const O = holder[m] as ((s: unknown, t: string, u?: string | null) => void) | undefined;
      if (typeof O !== "function") continue;
      const desc = Object.getOwnPropertyDescriptor(holder, m);
      const wrapped = nativeFn(function (this: unknown, st: unknown, t: string, u?: string | null) {
        if (this !== hist) return O.call(this, st, t, u);
        if (u == null || u === "") return O.call(this, st, t, u);
        const virt = toVirtual(String(u));
        if (virt === null) return O.call(this, st, t, u);
        cur = virt;
        moved(virt);
        return O.call(this, st, t, anchor(virt));
      }, m, 2);
      if (desc?.configurable) Object.defineProperty(holder, m, { ...desc, value: wrapped });
      else holder[m] = wrapped;
    }
  }

  /* The mirror answers virtual reads, so engine internals read the native
     href through the descriptor captured here. */
  const realHref = ((): (() => string) => {
    let g: ((this: object) => unknown) | null = null;
    try {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(nat) as object, "href");
      g = d && typeof d.get === "function" ? (d.get as (this: object) => unknown) : null;
    } catch {
      g = null;
    }
    const gg = g;
    return (): string => {
      try {
        return gg ? String(gg.call(nat)) : String(nat.href);
      } catch {
        return "";
      }
    };
  })();
  const sync = (): void => {
    let u: URL;
    try {
      u = new NativeURL(realHref());
    } catch {
      return;
    }
    const p = fromNative(u);
    if (p !== null) {
      cur = p;
      moved(p);
      return;
    }
    if (initialBase !== null && u.pathname === entry && u.search === natUrl.search && cur.split("#")[0] !== initialBase) {
      const back = initialBase + u.hash;
      cur = back;
      moved(back);
      return;
    }

    cur = cur.split("#")[0] + u.hash;
  };
  const AE = w.addEventListener as
    | ((t: string, fn: () => void) => void)
    | undefined;
  if (typeof AE === "function") {
    AE.call(w, "popstate", sync);
    AE.call(w, "hashchange", sync);
  }

  const store = engineSessionStorage(w);
  const bootAt = Date.now();
  const prev = readReloadGuard(store);
  // A fresh page record is the next document's loop counter. A boot record
  // would replace it with an entry that guardedBy intentionally ignores.
  if (prev === null || bootAt - prev.t >= RELOAD_GUARD_WINDOW_MS) {
    writeReloadGuard(store, { v: cur, t: bootAt, n: 0 }, "boot");
  }

  let cachedCurStr = "";
  let cachedCurUrl: URL | null = null;
  const curUrl = (): URL => {
    if (cachedCurUrl === null || cur !== cachedCurStr) {
      cachedCurStr = cur;
      cachedCurUrl = new NativeURL("http://v" + cur);
    }
    return cachedCurUrl;
  };

  const zl = {
    get href(): string {
      return vOrigin() + cur;
    },

    get baseURI(): string {
      return vbaseOf();
    },
    set href(v: string) {
      go(v, false);
    },
    get pathname(): string {
      return curUrl().pathname;
    },

    set pathname(v: string) {
      let u: URL;
      try {
        u = new NativeURL(String(v), "http://v" + cur);
      } catch {
        return;
      }
      const c = curUrl();
      go(u.pathname + c.search + c.hash, false);
    },
    get search(): string {
      return curUrl().search;
    },

    set search(v: string) {
      const c = curUrl();
      const sv = String(v);
      const q = sv === "" || sv === "?" ? "" : sv.startsWith("?") ? sv : "?" + sv;
      go(c.pathname + q + c.hash, false);
    },
    get hash(): string {
      return curUrl().hash;
    },

    set hash(v: string) {
      const h = v === "" ? "" : v.startsWith("#") ? v : "#" + v;
      cur = cur.split("#")[0] + h;
      moved(cur);
      try {
        (nat as { hash: string }).hash = h;
      } catch {
      }
    },

    get origin(): string {
      return vOrigin();
    },
    get protocol(): string {
      return voUrl()?.protocol ?? natUrl.protocol;
    },
    get host(): string {
      return voUrl()?.host ?? natUrl.host;
    },
    get hostname(): string {
      return voUrl()?.hostname ?? natUrl.hostname;
    },
    get port(): string {
      return voUrl()?.port ?? natUrl.port;
    },

    get ancestorOrigins(): AncestorOriginsList {
      return vAncestorOrigins();
    },
    assign(u: string): void {
      go(u, false);
    },
    replace(u: string): void {
      go(u, true);
    },
    reload(): void {
      const self = (w as Record<string, unknown>).__zlSelfReload === true;
      const now = Date.now();
      const src: ReloadGuardSource = self ? "self" : "page";
      if (self) {
        try { delete (w as Record<string, unknown>).__zlSelfReload; } catch {  }
        const g = readReloadGuard(store);
        if (g !== null && g.v === cur && now - g.t >= 0 && now - g.t < RELOAD_GUARD_SELF_PAUSE_MS) {
          try { console.warn("[zl] engine self-reload of unchanged URL paused"); } catch { }
          return;
        }
      }
      const verdict = reloadGuardVerdict(guardedBy(readReloadGuard(store)), cur, now);
      writeReloadGuard(store, verdict.allow || self ? { ...verdict.next, t: now } : verdict.next, src);
      if (!self && !verdict.allow) {
        try {
          console.warn(
            "[zl] page reload of this document refused, repeat " + verdict.next.n + ": " + cur,
          );
        } catch {  }
        tellPageReload(cur, verdict.next.n, false);
        return;
      }
      tellPageReload(cur, verdict.next.n, true);
      nat.reload();
    },

    toString(): string {
      return vOrigin() + cur;
    },
  };

  try {
    const bd = Object.getOwnPropertyDescriptor(zl, "baseURI");
    if (bd) Object.defineProperty(zl, "baseURI", { ...bd, enumerable: false });
  } catch {
  }
  try {
    const LP = (w as { Location?: { prototype?: object } }).Location?.prototype;
    if (LP) Object.setPrototypeOf(zl, LP);
  } catch {

  }
  try {
    Object.defineProperty(w, "__zl", { value: zl, configurable: true });
  } catch {
  }
  if (originMode === "virtual") {
    let dproto: object | null = null;
    try {
      const d = w.document as Document | undefined;
      dproto = d ? (Object.getPrototypeOf(d) as object) : null;
    } catch {
      dproto = null;
    }
    let wproto: object | null = null;
    try {
      wproto = Object.getPrototypeOf(w) as object;
    } catch {
      wproto = null;
    }
    const over = (proto: object | null, key: string, get: () => string): void => {
      for (let p = proto, i = 0; p && i < 4; i++) {
        try {
          const d = Object.getOwnPropertyDescriptor(p, key);
          if (d && typeof d.get === "function") {
            const orig = d.get;
            const impl = function (this: unknown): string {
              const nat = String(orig.call(this));
              if (nat === origin) return get();
              if (nat.startsWith(origin)) {
                const ch = nat.charCodeAt(origin.length);
                if (ch === 47 || ch === 63 || ch === 35) return get();
              }
              return nat;
            };
            Object.defineProperty(p, key, {
              configurable: true,
              enumerable: d.enumerable,
              get: nativeGetter(key, impl) ?? impl,
            });
            return;
          }
          p = Object.getPrototypeOf(p) as object | null;
        } catch {
          return;
        }
      }
    };
    over(dproto, "URL", () => vOrigin() + cur);
    over(dproto, "documentURI", () => vOrigin() + cur);
    over(dproto, "baseURI", () => vbaseOf());
    over(dproto, "referrer", () => vReferrer());
    over(wproto, "origin", () => vOrigin());
    /* In Chromium window.origin is an own accessor on the global, which
       shadows Window.prototype, so the prototype patch above never fires. */
    over(w, "origin", () => vOrigin());
    const virtualNavUrl = (raw: string): string => {
      if (typeof raw !== "string" || !raw) return raw;
      if (!origin || !raw.startsWith(origin)) return raw;
      const rest = raw.slice(origin.length);
      const prelIdx = rest.indexOf("/__zl_prel__/");
      if (prelIdx >= 0) {
        try {
          const dec = decodeURIComponent(rest.slice(prelIdx + 13).split(/[?#]/)[0]);
          if (dec.startsWith("/")) return vOrigin() + dec;
        } catch {}
      }
      if (rest.startsWith("/__zl_nav__/")) {
        try {
          const dec = b64uDecodeText(rest.slice(12).split(/[?#]/)[0]);
          if (dec && /^https?:\/\//.test(dec)) return dec;
        } catch {}
      }
      if (rest.startsWith("/j/") || rest.startsWith("/zl/")) {
        try {
          const dec = decodePath(rest);
          if (dec && /^https?:\/\//.test(dec)) return dec;
        } catch {}
      }
      if (rest === "" || rest.startsWith("/") || rest.startsWith("?") || rest.startsWith("#")) {
        return vOrigin() + rest;
      }
      return raw;
    };
    for (const C of [w.NavigationHistoryEntry, w.NavigationDestination]) {
      const proto = (C as { prototype?: object } | undefined)?.prototype;
      const d = proto ? Object.getOwnPropertyDescriptor(proto, "url") : undefined;
      if (d && d.configurable && typeof d.get === "function") {
        const natNavGet = d.get;
        const impl = function (this: unknown): unknown {
          const r = natNavGet.call(this);
          return typeof r === "string" ? virtualNavUrl(r) : r;
        };
        Object.defineProperty(proto!, "url", {
          configurable: true,
          enumerable: d.enumerable,
          get: nativeGetter("url", impl) ?? impl,
        });
      }
    }
  }
}
export function applyAncLoc(w: Record<string, unknown>): void {
  if (typeof w.__zlAncLoc === "function") return;
  const validOrigin = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    try {
      const u = new NativeURL(value);
      const valid = /^https?:$/.test(u.protocol) && u.href === u.origin + "/";
      return valid ? u.origin : null;
    } catch {
      return null;
    }
  };
  const ancestorOrigin = (win: unknown): string | null => {
    try {
      const direct = validOrigin((win as { __zlVO?: unknown }).__zlVO);
      if (direct) return direct;
      if (win !== w.top) return null;
      let cur = w;
      const seen = new Set<unknown>([w]);
      for (;;) {
        const parent = (cur as { parent?: unknown }).parent;
        if (!parent || typeof parent !== "object" || parent === cur || seen.has(parent)) break;
        if (!("__zl" in parent)) break;
        seen.add(parent);
        cur = parent as Record<string, unknown>;
      }
      return cur === w ? null : validOrigin(cur.__zlVO);
    } catch {
      return null;
    }
  };
  const ancLoc = (win: unknown): unknown => {
    const real = (win as { location?: unknown })?.location;
    if (!real || typeof real !== "object") return real;
    const view = w.__zl;
    if (win === w) return view ?? real;
    if (view === undefined || real === view) return real;
    let same = false;
    try {
      void (real as { href?: unknown }).href;
      same = true;
    } catch {
      same = false;
    }
    const vo = ancestorOrigin(win);
    if (same && !vo) return real;
    // Never pass a cross-origin Location as the Proxy target: V8 runs
    // [[GetOwnProperty]] on the target for Proxy invariant checks after the
    // get trap returns, which throws SecurityError on cross-origin Location.
    const realObj = real as Record<string | symbol, unknown>;
    const proxyTarget: Record<string | symbol, unknown> = same ? realObj : {};
    return new Proxy(proxyTarget, {
      get(_t, k): unknown {
        if (k === "origin" && vo) return vo;
        if (!same && (k === "assign" || k === "replace" || k === "reload")) {
          const f = realObj[k] as (...a: unknown[]) => unknown;
          return (...a: unknown[]): unknown => f.apply(realObj, a);
        }
        if (!same && k in (view as object)) {
          const vv = (view as Record<string | symbol, unknown>)[k];
          return typeof vv === "function" ? (vv as (...a: unknown[]) => unknown).bind(view) : vv;
        }
        try {
          const nv = realObj[k];
          return typeof nv === "function"
            ? (nv as (...a: unknown[]) => unknown).bind(realObj)
            : nv;
        } catch {
          return undefined;
        }
      },
      set(_t, k, v): boolean {
        realObj[k] = v;
        return true;
      },
    });
  };
  try {
    Object.defineProperty(w, "__zlAncLoc", {
      value: ancLoc,
      writable: true,
      configurable: true,
    });
  } catch {
  }
}

const IO_WRAPPED = Symbol.for("__zlIOWrapped");

export function applyIntersectionObserver(w: Record<string, unknown>): void {
  const N = w.IntersectionObserver as (new (...a: unknown[]) => { observe(t: Element): void; unobserve(t: Element): void; disconnect(): void }) | undefined;
  if (typeof N !== "function" || (N as unknown as Record<symbol, unknown>)[IO_WRAPPED]) return;
  let xo = false;
  try {
    const t = w.top as { location?: { href?: unknown } } | undefined;
    if (t && t !== w) void t.location?.href;
  } catch { xo = true; }
  const d = w.document as Document | undefined;
  const W = new Proxy(N, {
    construct(target, a, nt) {
      const o = a[1] as { root?: unknown; rootMargin?: unknown } | null | undefined;
      let i: { observe(t: Element): void; unobserve(t: Element): void; disconnect(): void };
      try {
        i = xo && o && typeof o === "object" && o.root == null && typeof o.rootMargin === "string" && /[1-9]/.test(o.rootMargin) && d
          ? Reflect.construct(target, [a[0], Object.assign({}, o, { root: d })], nt)
          : Reflect.construct(target, a, nt);
      } catch { i = Reflect.construct(target, a, nt); }
      if (d && typeof a[0] === "function") {
        let e: typeof i | undefined;
        const ob = i.observe.bind(i), un = i.unobserve.bind(i), dc = i.disconnect.bind(i);
        i.observe = (el: Element) => {
          if (el?.nodeType === 1 && (/^(IMG|PICTURE|SOURCE)$/.test(el.tagName) || el.matches?.("[data-src],[data-cmp-src]") || el.querySelector?.("img,picture"))) {
            try { (e ||= new N(a[0], { root: d, rootMargin: "50000px 0px" })).observe(el); return; } catch {}
          }
          ob(el);
        };
        i.unobserve = (el: Element) => { try { e?.unobserve(el); } catch {} un(el); };
        i.disconnect = () => { try { e?.disconnect(); } catch {} dc(); };
      }
      return i;
    },
  });
  try { Object.defineProperty(W, IO_WRAPPED, { value: true }); } catch {}
  markNative(W, "IntersectionObserver");
  try { Object.defineProperty(w, "IntersectionObserver", { value: W, writable: true, configurable: true }); } catch {}
  if (d) {
    const f = () => {
      try {
        d.querySelectorAll("img,[data-cmp-lazy]").forEach((el) => {
          const g = (k: string) => el.getAttribute(k);
          if (g("loading") === "lazy") el.setAttribute("loading", "eager");
          if (el.tagName === "IMG") {
            const s = !g("src") && (g("data-src") || g("data-lazy-src") || g("data-original"));
            if (s) el.setAttribute("src", s);
            const ss = !g("srcset") && g("data-srcset");
            if (ss) el.setAttribute("srcset", ss);
          }
          if (el.hasAttribute("data-cmp-lazy")) {
            el.removeAttribute("data-cmp-lazy");
            el.setAttribute("data-cmp-lazythreshold", "50000");
          }
        });
      } catch {}
    };
    d.readyState === "loading" ? d.addEventListener("DOMContentLoaded", f, { once: true }) : f();
  }
}
