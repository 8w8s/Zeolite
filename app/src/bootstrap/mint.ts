import { makeRel, navExcluded, navqToken, tokenShaped } from "./navguard";
import { NativeURL } from "./anchorshim";
import { controlQuery } from "./controlquery";

type AnyRecord = Record<string, any>;

const MINT_MEMO_CAP = 256;
const memo = new Map<string, Promise<string | null>>();
const minted = new Map<string, string>();
const destToRoute = new Map<string, string>();

export function recordMinted(route: string, dest: string): void {
  if (minted.size >= MINT_MEMO_CAP) {
    const oldest = minted.keys().next();
    if (!oldest.done) minted.delete(oldest.value);
  }
  minted.set(route, dest);
  if (destToRoute.size >= MINT_MEMO_CAP) {
    const oldest = destToRoute.keys().next();
    if (!oldest.done) destToRoute.delete(oldest.value);
  }
  destToRoute.set(dest, route);
}

export function lookupMinted(route: string): string | null {
  return minted.get(route) ?? null;
}

export function mintRoute(dest: string, nav = false, timeout = 5000): Promise<string | null> {

  const key = nav ? "nav:" + dest : dest;
  const hit = memo.get(key);
  if (hit) {
    // LRU by recency: re-insert so eviction order tracks usage.
    memo.delete(key);
    memo.set(key, hit);
    return hit;
  }
  const p = new Promise<string | null>((resolve) => {
    controlQuery(nav ? { type: "zl:mint", dest, nav: true } : { type: "zl:mint", dest }, (m) => {
      resolve(typeof m?.route === "string" ? m.route : null);
    }, timeout);
  });
  if (memo.size >= MINT_MEMO_CAP) {
    const oldest = memo.keys().next();
    if (!oldest.done) memo.delete(oldest.value);
  }
  memo.set(key, p);
  p.then((route) => {
    if (route) recordMinted(route, dest);
    else if (memo.get(key) === p) memo.delete(key);
  });
  return p;
}

export function routeAnchor(loc: string): string | undefined {
  let u: URL;
  try {
    u = new NativeURL(loc);
  } catch {
    return undefined;
  }
  const p = u.pathname;
  if (p.startsWith("/__zl_") || tokenShaped(p)) return p;

  if (navExcluded(p)) return undefined;
  return navqToken(u.search) !== null ? p : undefined;
}

export function applyReemit(
  w: Record<string, unknown>,
  parentRoutePath?: string,
  parentNavq?: string | null,
): void {
  const loc = w.location as { href: string; origin: string } | undefined;
  if (!loc || typeof loc.href !== "string") return;

  const crossDest = (v: string): string | null => {
    let u: URL;
    try {
      u = new NativeURL(v, loc.href);
    } catch {
      return null;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.origin === loc.origin) return null;
    return u.href;
  };

  const relRoute = makeRel(parentRoutePath, loc.origin, parentNavq);

  const mark = (init: RequestInit | undefined, kind: string): RequestInit => {
    const headers = new Headers(init?.headers);
    headers.set("x-zl-i", kind);
    return { ...init, headers };
  };

  const OF = w.fetch as typeof fetch | undefined;
  if (typeof OF === "function") {
    const virtualizeResp = (p: Promise<Response>, virtUrl?: string): Promise<Response> =>
      p.then((res) => {
        try {
          if (!res || typeof res.url !== "string") return res;
          let next = "";
          if (virtUrl && !res.redirected && res.url !== virtUrl) {
            next = virtUrl;
          } else {
            const vo = (w as AnyRecord).__zlVO;
            if (typeof vo === "string" && vo && res.url.startsWith(loc.origin + "/") && !res.url.startsWith(loc.origin + "/j/")) {
              next = vo + res.url.slice(loc.origin.length);
            }
          }
          if (next) {
            Object.defineProperty(res, "url", { value: next, configurable: true, enumerable: true });
          }
        } catch {}
        return res;
      });
    w.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      // a Request carries its own url, method, headers and body
      const req =
        typeof Request === "function" && input instanceof Request ? (input as Request) : null;
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : req
              ? req.url
              : null;
      if (url === null) return virtualizeResp(OF(input, init));
      const rel = relRoute(url);
      const d = rel ? null : crossDest(url);
      if ((rel || d) && init?.integrity) init = { ...init, integrity: undefined };
      const toFetchInput = (route: string): RequestInfo | null => {
        if (!req) return route as RequestInfo;
        try {
          const target = new NativeURL(route, loc.href).href;
          const ri: RequestInit & { duplex?: string } = {
            method: req.method, headers: req.headers, mode: req.mode,
            credentials: req.credentials, cache: req.cache, redirect: req.redirect,
            referrer: req.referrer, referrerPolicy: req.referrerPolicy, signal: req.signal,
          };
          if (req.body && req.method !== "GET" && req.method !== "HEAD") {
            ri.body = req.body;
            ri.duplex = "half";
          }
          return new Request(target, ri);
        } catch {
          return null;
        }
      };
      if (rel) {
        const mapped = toFetchInput(rel);
        return virtualizeResp(OF((mapped ?? input) as RequestInfo, init));
      }
      if (!d) return virtualizeResp(OF(input, init));
      return mintRoute(d).then((route) => {
        if (!route) return virtualizeResp(OF(input, init));
        if (!req) return virtualizeResp(OF(route as RequestInfo, mark(init, "fetch")), d);
        const copy = toFetchInput(route) as Request | null;
        if (!copy) return virtualizeResp(OF(input, init));
        try {
          copy.headers.set("x-zl-i", "fetch");
        } catch {

        }
        return virtualizeResp(OF(copy as RequestInfo, init), d);
      });
    };
  }

  let unloading = false;
  const wadd = (w as { addEventListener?: (t: string, l: () => void) => void })
    .addEventListener;
  if (typeof wadd === "function") wadd.call(w, "pagehide", () => { unloading = true; });

  if (typeof wadd === "function") wadd.call(w, "pageshow", () => { unloading = false; });
  const navg = w.navigator as
    | { sendBeacon?: (u: string | URL, d?: BodyInit | null) => boolean }
    | undefined;
  const OB = navg && typeof navg.sendBeacon === "function" ? navg.sendBeacon : undefined;
  if (navg && OB) {
    const native = (u: string | URL, d?: BodyInit | null): boolean => {
      try {
        return OB.call(navg, u, d ?? null);
      } catch {
        return false;
      }
    };
    navg.sendBeacon = function (u: string | URL, d?: BodyInit | null): boolean {
      const s = typeof u === "string" ? u : u instanceof URL ? u.href : null;
      if (s === null) return native(u, d);
      const rel = relRoute(s);
      if (unloading) {
        if (rel) return native(rel, d);
        const dest = crossDest(s);
        const cached = dest ? destToRoute.get(dest) : undefined;
        return native(cached ?? u, d);
      }

      const post = (t: string): boolean => {
        if (!OF) return false;
        OF(t, mark({ method: "POST", body: d ?? null, keepalive: true }, "beacon")).catch(() => {

        });
        return true;
      };
      if (rel) return post(rel) || native(rel, d);
      const dest = crossDest(s);
      if (!dest) return native(u, d);
      mintRoute(dest).then((route) => {
        if (!route) { native(u, d); return; }
        if (unloading || !post(route)) native(route, d);
      });
      return true;
    };
  }

  const OX = w.XMLHttpRequest as AnyRecord | undefined;
  if (OX && typeof OX.prototype.open === "function") {
    type Pend = {
      method: string;
      url: string;
      user: string | null;
      pw: string | null;
      headers: Array<[string, string]>;
    };
    const OOpen = OX.prototype.open as (...a: unknown[]) => unknown;
    const OHdr = OX.prototype.setRequestHeader as (...a: unknown[]) => unknown;
    const OSend = OX.prototype.send as (...a: unknown[]) => unknown;
    const pend = new WeakMap<object, Pend>();
    const xhrVirtUrl = new WeakMap<object, string>();
    OX.prototype.open = function (this: AnyRecord, ...a: unknown[]) {
      const s =
        typeof a[1] === "string" ? a[1] : a[1] instanceof URL ? (a[1] as URL).href : String(a[1] ?? "");
      const isAsync = a[2] === undefined || a[2] === true;
      const dest = isAsync ? crossDest(s) : null;
      if (!dest) {
        pend.delete(this);
        xhrVirtUrl.delete(this);
        delete this.readyState;

        const rel = isAsync ? relRoute(s) : null;
        const result = rel
          ? OOpen.apply(this, [a[0], rel, ...a.slice(2)])
          : OOpen.apply(this, a);
        return result;
      }
      xhrVirtUrl.set(this, dest);
      pend.set(this, {
        method: String(a[0]),
        url: dest,
        user: a[3] == null ? null : String(a[3]),
        pw: a[4] == null ? null : String(a[4]),
        headers: [],
      });

      Object.defineProperty(this, "readyState", {
        configurable: true,
        enumerable: false,
        get: () => 1,
      });
    };
    OX.prototype.setRequestHeader = function (this: AnyRecord, ...a: unknown[]) {
      const st = pend.get(this);
      if (st) {
        st.headers.push([String(a[0]), String(a[1])]);
        return;
      }
      return OHdr.apply(this, a);
    };
    OX.prototype.send = function (this: AnyRecord, ...a: unknown[]) {
      const st = pend.get(this);
      if (!st) return OSend.apply(this, a);
      const self = this;
      mintRoute(st.url).then((route) => {
        if (pend.get(self) !== st) return;
        pend.delete(self);
        delete self.readyState;
        OOpen.call(self, st.method, route ?? st.url, true, st.user, st.pw);
        if (route) OHdr.call(self, "x-zl-i", "xhr");
        for (const h of st.headers) OHdr.call(self, h[0], h[1]);
        OSend.apply(self, a);
      });
    };

    const OAbort = OX.prototype.abort as ((...a: unknown[]) => unknown) | undefined;
    OX.prototype.abort = function (this: AnyRecord, ...a: unknown[]) {
      pend.delete(this);
      delete this.readyState;
      return OAbort?.apply(this, a);
    };
    const rDesc = Object.getOwnPropertyDescriptor(OX.prototype, "responseURL");
    if (rDesc?.configurable && typeof rDesc.get === "function") {
      const origRespUrl = rDesc.get as (this: AnyRecord) => string;
      Object.defineProperty(OX.prototype, "responseURL", {
        configurable: true,
        enumerable: rDesc.enumerable,
        get(this: AnyRecord): string {
          const raw = origRespUrl.call(this);
          if (!raw || typeof raw !== "string") return raw;
          if (raw.startsWith(loc.origin + "/")) {
            const rest = raw.slice(loc.origin.length);
            const minted = lookupMinted(rest);
            if (minted) return minted;
            const tracked = xhrVirtUrl.get(this);
            if (tracked && (rest.startsWith("/zl/") || rest.startsWith("/j/"))) return tracked;
            const vo = (w as AnyRecord).__zlVO;
            if (typeof vo === "string" && vo && !rest.startsWith("/j/") && !rest.startsWith("/zl/")) {
              return vo + rest;
            }
          }
          return raw;
        },
      });
    }
  }

  const OES = w.EventSource as
    | (new (u: string, o?: { withCredentials?: boolean }) => EventSource)
    | undefined;
  if (OES) {
    const CES = OES;
    const SHIM = function (this: AnyRecord, target0: string, o?: { withCredentials?: boolean }) {
      const es = new EventTarget() as AnyRecord;
      const on: Record<string, ((e: unknown) => unknown) | undefined> = {};

      type Reg = {
        type: string;
        l: EventListenerOrEventListenerObject;
        o?: unknown;
        cap: boolean;
        w: (e: unknown) => void;
      };
      const regs: Reg[] = [];
      let real: EventSource | null = null;
      let closed = false;
      const creds = !!(o && o.withCredentials);
      const bindOn = (type: string) => {
        if (real)
          (real as AnyRecord)["on" + type] = (e: unknown) => {
            try {
              on[type]?.call(es, e);
            } catch {
            }
          };
      };
      const attach = (u: string) => {
        real = new CES(u, { withCredentials: creds });
        for (const type of Object.keys(on)) bindOn(type);
        if (typeof (real as AnyRecord).addEventListener === "function")
          for (const r of regs) (real as AnyRecord).addEventListener(r.type, r.w, r.o);
      };
      const nativeAdd = es.addEventListener.bind(es) as (...a: unknown[]) => void;
      const nativeRemove = es.removeEventListener.bind(es) as (...a: unknown[]) => void;

      Object.setPrototypeOf(es, CES.prototype);
      const isListener = (l: unknown): l is EventListenerOrEventListenerObject =>
        typeof l === "function" ||
        (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
      const capOf = (o: unknown) =>
        !!(o === true || (o && typeof o === "object" && (o as AnyRecord).capture));
      const run = (l: EventListenerOrEventListenerObject, e: unknown) => {
        try {
          if (typeof l === "function") (l as (ev: unknown) => void).call(es, e);
          else (l as { handleEvent: (ev: unknown) => void }).handleEvent(e);
        } catch {
        }
      };
      const drop = (r: Reg) => {
        const i = regs.indexOf(r);
        if (i >= 0) regs.splice(i, 1);
        if (real && typeof (real as AnyRecord).removeEventListener === "function")
          (real as AnyRecord).removeEventListener(r.type, r.w, r.o);
      };
      es.addEventListener = function (this: AnyRecord, ...a: unknown[]) {
        const type = String(a[0]);
        if (isListener(a[1])) {
          const o = a[2];
          const once = !!(o && typeof o === "object" && (o as AnyRecord).once);
          const sig = o && typeof o === "object" ? (o as AnyRecord).signal : undefined;
          if (sig && (sig as AbortSignal).aborted) return nativeAdd(...a);
          if (!regs.some((r) => r.type === type && r.l === a[1] && r.cap === capOf(o))) {
            const l = a[1] as EventListenerOrEventListenerObject;
            const r: Reg = { type, l, o, cap: capOf(o), w: (e) => run(l, e) };
            if (once) r.w = (e) => { run(l, e); drop(r); };
            if (sig) (sig as AbortSignal).addEventListener("abort", () => drop(r), { once: true });
            regs.push(r);
            if (real && typeof (real as AnyRecord).addEventListener === "function")
              (real as AnyRecord).addEventListener(type, r.w, o);
          }
        }
        return nativeAdd(...a);
      };
      es.removeEventListener = function (this: AnyRecord, ...a: unknown[]) {
        const type = String(a[0]);
        if (isListener(a[1])) {
          const i = regs.findIndex(
            (r) => r.type === type && r.l === a[1] && r.cap === capOf(a[2]),
          );
          if (i >= 0) {
            const [r] = regs.splice(i, 1);
            if (real && typeof (real as AnyRecord).removeEventListener === "function")
              (real as AnyRecord).removeEventListener(r.type, r.w, r.o);
          }
        }
        return nativeRemove(...a);
      };
      for (const type of ["open", "message", "error"]) {
        Object.defineProperty(es, "on" + type, {
          configurable: true,
          enumerable: true,
          get: () => on[type],
          set: (fn: unknown) => {
            on[type] = fn as (e: unknown) => unknown | undefined;
            bindOn(type);
          },
        });
      }
      const resolvedUrl = (() => {
        const s = String(target0);
        try {
          const base = String((w.__zl as AnyRecord | undefined)?.href ?? (w.location as AnyRecord | undefined)?.href ?? "");
          return base ? new NativeURL(s, base).href : new NativeURL(s).href;
        } catch {
          return s;
        }
      })();
      Object.defineProperties(es, {
        readyState: {
          get: () => (real ? (real as AnyRecord).readyState : closed ? 2 : 0),
          configurable: true,
          enumerable: true,
        },
        url: {
          get: () => resolvedUrl,
          configurable: true,
          enumerable: true,
        },
        withCredentials: { get: () => creds, configurable: true, enumerable: true },
        close: {
          value: () => {
            closed = true;
            if (real) (real as AnyRecord).close?.();
          },
          configurable: true,
          enumerable: true,
        },
      });
      const dest = crossDest(target0);
      const rel = relRoute(target0);
      if (rel) attach(rel);
      else if (!dest) attach(target0);
      else
        mintRoute(dest).then((route) => {
          if (!closed) attach(route ?? target0);
        });
      return es;
    } as unknown as new (u: string, o?: { withCredentials?: boolean }) => EventSource;
    (SHIM as AnyRecord).CONNECTING = 0;
    (SHIM as AnyRecord).OPEN = 1;
    (SHIM as AnyRecord).CLOSED = 2;
    (SHIM as AnyRecord).prototype = CES.prototype;
    w.EventSource = SHIM;
  }
}
