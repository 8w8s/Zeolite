import { NativeURL } from "./anchorshim";
import { controlQuery } from "./controlquery";
import { markNative } from "./native";
import { swc } from "./siteid";

const isWrapper = (d: unknown): boolean =>
 !!d &&
 typeof d === "object" &&
 ((d as { zl?: unknown }).zl === "ws" || (d as { zl?: unknown }).zl === "mint");

export const tapChannel = (t: Worker | MessagePort): void => {
 const nativeAdd = t.addEventListener.bind(t) as (...a: unknown[]) => void;
 const nativeRemove = t.removeEventListener.bind(t) as (...a: unknown[]) => void;

 const wrapped = new WeakMap<object, Map<boolean, EventListener>>();
 const capOf = (o: unknown): boolean =>
  !!o && (typeof o === "object" ? !!(o as { capture?: unknown }).capture : true);
 let app: ((ev: MessageEvent) => unknown) | null = null;
 let delivery = false;
 const deliver = (ev: Event) => {
  if (app && !isWrapper((ev as MessageEvent).data)) {
   try {
    app.call(t, ev as MessageEvent);
   } catch {  }
  }
 };
 Object.defineProperty(t, "onmessage", {
  configurable: true,
  enumerable: true,
  get: () => app,
  set: (fn: unknown) => {
   app = typeof fn === "function" ? (fn as (ev: MessageEvent) => unknown) : null;
   if (app && !delivery) {
    delivery = true;
    nativeAdd("message", deliver);
    const st = (t as { start?: () => void }).start;
    if (typeof st === "function") st.call(t);
   }
  },
 });

 const isListener = (l: unknown): l is object =>
  typeof l === "function" ||
  (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
 const call = (l: object, ev: Event) =>
  typeof l === "function"
   ? (l as EventListener).call(t, ev)
   : (l as { handleEvent: (e: Event) => void }).handleEvent(ev);
 t.addEventListener = function (this: Worker | MessagePort, ...a: unknown[]) {
  if (a[0] === "message" && isListener(a[1])) {
   const orig = a[1] as object;
   const cap = capOf(a[2]);
   let byCap = wrapped.get(orig);
   if (!byCap) {
    byCap = new Map();
    wrapped.set(orig, byCap);
   }
   let fwd = byCap.get(cap);
   if (!fwd) {
    fwd = (ev: Event) => {
     if (isWrapper((ev as MessageEvent).data)) return;
     call(orig, ev);
    };
    byCap.set(cap, fwd);
   }
   return nativeAdd(a[0], fwd, a[2]);
  }
  return nativeAdd(...a);
 } as unknown as (...a: unknown[]) => void;
 t.removeEventListener = function (this: Worker | MessagePort, ...a: unknown[]) {
  const fwd =
   a[0] === "message" && isListener(a[1])
    ? wrapped.get(a[1] as object)?.get(capOf(a[2]))
    : undefined;
  return nativeRemove(a[0], fwd ?? a[1], a[2]);
 } as unknown as (...a: unknown[]) => void;
};

export const zlBwUrl = (origin: string, site: string, base: string): string =>
 origin + "/zl-bw/?c=" + encodeURIComponent(JSON.stringify({ s: site, b: base }));

/* the wrapped blob is a second URL for the same source; every kind frees it
   once it has loaded, not only modules */
const ZL_BLOB_REVOKE = "\n;try{URL.revokeObjectURL(self.location.href)}catch{}";

export const zlBlobWrapSource = (kind: "classic" | "module", preludeUrl: string, text: string): string =>
 (kind === "module"
  ? "import " + JSON.stringify(preludeUrl) + ";\n" + text
  : "importScripts(" + JSON.stringify(preludeUrl) + ");\n" + text) + ZL_BLOB_REVOKE;

const zlSyncBlobText = (u: string): string | null => {
 try {
  const x = new XMLHttpRequest();
  x.open("GET", u, false);
  x.send(null);
  return x.status === 200 && typeof x.responseText === "string" ? x.responseText : null;
 } catch {
  return null;
 }
};

let zlNatFetch: ((u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>) | null = null;
export const zlBwSetFetchForTests = (f: unknown): void => {
 zlNatFetch =
  typeof f === "function"
   ? (f as (u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>)
   : null;
};
const zlBwPreludeCache = new Map<string, string>();
const zlBwPreludeInflight = new Map<string, Promise<boolean>>();
const ZL_BW_PRELUDE_CAP = 16;
const zlBwPreludeStore = (preludeUrl: string, t: string): void => {
 if (zlBwPreludeCache.size >= ZL_BW_PRELUDE_CAP) { const k = zlBwPreludeCache.keys().next().value; if (k !== undefined) zlBwPreludeCache.delete(k); }
 zlBwPreludeCache.set(preludeUrl, t);
};
export const zlBwPreludeWarm = (preludeUrl: string): Promise<boolean> => {
 const hit = zlBwPreludeCache.get(preludeUrl);
 if (hit !== undefined) return Promise.resolve(true);
 const pend = zlBwPreludeInflight.get(preludeUrl);
 if (pend) return pend;
 const p = (async (): Promise<boolean> => {
  try {
   const f = zlNatFetch ?? (globalThis as unknown as { fetch?: unknown }).fetch;
   if (typeof f !== "function") return false;
   const r = await (f as (u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>).call(
    globalThis,
    preludeUrl,
    { credentials: "same-origin", cache: "no-store" },
   );
   if (!r || !r.ok) return false;
   const t = await r.text();
   if (t.indexOf("__zlPreludeInit") < 0) return false;
   zlBwPreludeStore(preludeUrl, t);
   return true;
  } catch {
   return false;
  } finally {
   zlBwPreludeInflight.delete(preludeUrl);
  }
 })();
 zlBwPreludeInflight.set(preludeUrl, p);
 return p;
};
export const zlBwPreludeText = (preludeUrl: string): string | null => {
 const hit = zlBwPreludeCache.get(preludeUrl);
 if (hit !== undefined) return hit;
 const t = zlSyncBlobText(preludeUrl);
 if (t !== null && t.indexOf("__zlPreludeInit") >= 0) {
  zlBwPreludeStore(preludeUrl, t);
  return t;
 }

 void zlBwPreludeWarm(preludeUrl);
 return null;
};

export const zlBwPreludeClearForTests = (): void => {
 zlBwPreludeCache.clear();
 zlBwPreludeInflight.clear();
 zlNatFetch = null;
};

export const zlBlobWrapInlineSource = (preludeText: string, text: string): string =>
 preludeText + "\n" + text + ZL_BLOB_REVOKE;

const zlVbaseOf = (w: Record<string, unknown>, pageUrl: string): string => {
 const vo = w.__zlVO;
 const vp = (w.__ZL as { vpath?: unknown } | undefined)?.vpath;
 if (typeof vo === "string" && vo && vo !== "null") {
  if (typeof vp === "string" && vp[0] === "/") return vo + vp;
  const vh = (w.__zl as { href?: unknown } | undefined)?.href;
  if (typeof vh === "string" && vh.startsWith(vo)) return vh;
  try {
   const u = new NativeURL(pageUrl);
   if (!u.pathname.startsWith("/j/") && !u.pathname.startsWith("/zl/")) {
    return vo + u.pathname + u.search + u.hash;
   }
  } catch {}
 }
 return pageUrl;
};

export const zlWrapWorkerUrl = (
 w: Record<string, unknown>,
 site: string,
 pageUrl: string,
 u: string,
 o?: { type?: string },
): string | null => {
 const us = typeof u === "string" ? u : (u && typeof (u as { href?: unknown }).href === "string" ? (u as { href: string }).href : "");
 if (!us.startsWith("blob:")) return null;
 u = us;
 if (!site) return null;

 const ctl = swc();
 if (!ctl || typeof ctl.scriptURL !== "string") return null;
 let origin = "";
 try {
  origin = new NativeURL(ctl.scriptURL).origin;
 } catch {
  return null;
 }
 const base = zlVbaseOf(w, pageUrl);
 if (!base) return null;
 const text = zlSyncBlobText(u);
 if (text === null) return null;
 const kind = o && o.type === "module" ? "module" : "classic";
 const preludeUrl = zlBwUrl(origin, site, base);
 const pagePreludeUrl = base !== pageUrl ? zlBwUrl(origin, site, pageUrl) : null;
 let preludeText =
  zlBwPreludeCache.get(preludeUrl) ??
  (pagePreludeUrl ? zlBwPreludeCache.get(pagePreludeUrl) : undefined) ??
  null;
 if (preludeText !== null) {
  if (pagePreludeUrl && !zlBwPreludeCache.has(preludeUrl)) void zlBwPreludeWarm(preludeUrl);
 } else {
  preludeText = zlBwPreludeText(preludeUrl);
  if (preludeText === null && pagePreludeUrl) {
   preludeText = zlBwPreludeText(pagePreludeUrl);
  }
 }
 const src = preludeText !== null
  ? zlBlobWrapInlineSource(preludeText, text)
  : zlBlobWrapSource(kind, preludeUrl, text);
 try {
  const U = (globalThis as unknown as { URL?: { createObjectURL?: unknown } }).URL;
  const B = (globalThis as unknown as { Blob?: new (p: unknown[], o2?: { type: string }) => unknown }).Blob;
  if (!U || typeof U.createObjectURL !== "function" || !B) return null;
  return U.createObjectURL(new B([src], { type: "text/javascript" }));
 } catch {
  return null;
 }
};

const zlRelativizeWorkerUrl = (w: Record<string, unknown>, u: string | URL): string | URL => {
 const s = typeof u === "string" ? u : u instanceof URL ? u.href : (u != null ? String(u) : "");
 const vo = typeof w.__zlVO === "string" ? w.__zlVO : "";
 if (vo && s.startsWith(vo) && (s.length === vo.length || s[vo.length] === "/" || s[vo.length] === "?" || s[vo.length] === "#")) {
  return s.slice(vo.length) || "/";
 }
 return u;
};

export function applyRelay(w: Record<string, unknown>, site: string, pageUrl: string): void {

try {
 if (!zlNatFetch) {
  const wf = (w as { fetch?: unknown }).fetch;
  if (typeof wf === "function") {
   zlNatFetch = wf.bind(w) as (u: string, i?: unknown) => Promise<{ ok: boolean; text(): Promise<string> }>;
  }
 }
} catch {  }

try {
 const ctl0 = swc();
 const b0 = zlVbaseOf(w, pageUrl);
 if (ctl0 && typeof ctl0.scriptURL === "string" && b0) {
  const o0 = new NativeURL(ctl0.scriptURL).origin;
  /* b0 === pageUrl may mean __zlVO is not set yet: wait a tick before warming */
  const early = b0 !== pageUrl;
  if (early) void zlBwPreludeWarm(zlBwUrl(o0, site, b0));
  setTimeout(() => {
   try {
    const b1 = zlVbaseOf(w, pageUrl);
    const virt = (w.__ZL as { locationOrigin?: unknown } | undefined)?.locationOrigin === "virtual";
    if (b1 && !(virt && b1 === pageUrl) && (!early || b1 !== b0)) void zlBwPreludeWarm(zlBwUrl(o0, site, b1));
   } catch {  }
  }, 0);
 }
} catch {  }

const relay = (e: MessageEvent) => {
 const d = e.data as { zl?: string; msg?: unknown };
 if (d && (d.zl === "ws" || d.zl === "mint")) {
    const ctl = swc();
 if (ctl) ctl.postMessage(d.msg, e.ports as unknown as MessagePort[]);
 else {

 const p = e.ports[0];
 if (p) {

 if (d.zl === "mint") p.postMessage({ ok: false, error: "no controller" });
 else p.postMessage({ ev: "error", code: 1006, clean: false });
 p.close();
 }
 }
 }
};

const windowRelay = (e: MessageEvent) => {
 if (e.origin !== location.origin || (e.source as unknown) !== w) return;
 relay(e);
};
addEventListener("message", windowRelay);

{

 type SWArg = string | { name?: string; type?: string; credentials?: string };

 const swBlobWrapCache = new Map<string, string>();
 const OSW = w.SharedWorker as (new (u: string, o?: SWArg) => SharedWorker) | undefined;
 if (OSW) {
 const SWC: new (u: string, o?: SWArg) => SharedWorker = OSW;
 class ZlSharedWorker extends SWC {
  constructor(u: string, o?: SWArg) {

   const mode = typeof o === "object" && o ? o.type ?? "classic" : "classic";
   const credentials = typeof o === "object" && o ? o.credentials ?? "same-origin" : "same-origin";
   const suffix = "\u0000zl:" + site + ":" + mode + ":" + credentials;
   const scoped: SWArg =
    typeof o === "string"
     ? o + suffix
     : { ...(o ?? {}), name: ((o && o.name) || "") + suffix };
   const skey = u + "\u0000" + site + "\u0000" + mode + "\u0000" + credentials;
   let wrapped = swBlobWrapCache.get(skey) ?? null;
   if (!wrapped) {
    wrapped = zlWrapWorkerUrl(w, site, pageUrl, u, typeof o === "object" && o ? o : undefined);
    if (wrapped) { if (swBlobWrapCache.size >= 32) { const ok = swBlobWrapCache.keys().next().value; if (ok !== undefined) { const ov = swBlobWrapCache.get(ok); swBlobWrapCache.delete(ok); if (ov) try { URL.revokeObjectURL(ov); } catch {} } } swBlobWrapCache.set(skey, wrapped); }
   }
   super((wrapped ?? zlRelativizeWorkerUrl(w, u)) as string, scoped);
   this.port.addEventListener("message", relay);
   tapChannel(this.port);
  }
 }
 try {
 w.SharedWorker = markNative(ZlSharedWorker, "SharedWorker");
 } catch {  }
 }
}

{
 const OW = w.Worker as (new (u: string, o?: WorkerOptions) => Worker) | undefined;
 if (OW) {
 const WC: new (u: string, o?: WorkerOptions) => Worker = OW;
 class ZlWorker extends WC {
  constructor(u: string, o?: WorkerOptions) {
   const wrapped = zlWrapWorkerUrl(w, site, pageUrl, u, o);
   super((wrapped ?? zlRelativizeWorkerUrl(w, u)) as string, o);
   this.addEventListener("message", relay);
   tapChannel(this);
  }
 }
 try {
 w.Worker = markNative(ZlWorker, "Worker");
 } catch {  }
 }
}

{
 const NS = (navigator as { serviceWorker?: unknown }).serviceWorker;
 if (NS && site) {
  if (typeof (w as { __zlSwAdd?: unknown }).__zlSwAdd !== "function") {
   const rawSwAdd =
     typeof (NS as { addEventListener?: unknown }).addEventListener === "function"
       ? ((NS as { addEventListener: (t: string, f: (ev: any) => void) => void }).addEventListener).bind(NS)
       : null;
   if (rawSwAdd) {
     try { Object.defineProperty(w, "__zlSwAdd", { value: rawSwAdd, configurable: true, enumerable: false }); } catch {}
   }
  }
  const regDesc = Object.getOwnPropertyDescriptor(NS, "register");
  if (regDesc && regDesc.writable === false) {
   return;
  }
  const LS = w.localStorage as unknown as Storage;
  const K = "swreg";

  const swEngOrigin = (() => {
    try {
      return new NativeURL(pageUrl).origin;
    } catch {
      return "";
    }
  })();
  const swQuery = (message: unknown, timeout: number): Promise<{ ok?: boolean; error?: string } | null> =>
    new Promise((res) => {
      controlQuery(message, res, timeout);
    });
  const swCfg = [
    NS as object,
    { get: () => LS.getItem(K), set: (v: string) => LS.setItem(K, v), clear: () => LS.removeItem(K) },
    () => zlVbaseOf(w, pageUrl),
    {
      engineOrigin: swEngOrigin,
      baseWaitMs: 2000,
      decodeRoutes: (routes: string[]) =>
        swQuery({ type: "zl:decodeRoutes", routes }, 5000).then((r) => {
          const d = (r as { dests?: unknown } | null)?.dests;
          return Array.isArray(d) ? (d as (string | null)[]) : null;
        }),
      forwardRegister: (payload: unknown) => swQuery(payload, 30000),
      forwardUnregister: (payload: unknown) => swQuery(payload, 5000),
      forwardUpdate: (payload: unknown) => swQuery(payload, 30000),
      forwardMessage: (payload: unknown) => swQuery(payload, 5000),
    },
  ];
  try {
    Object.defineProperty(w, "__zlSwShimCfg", { value: swCfg, configurable: true, enumerable: false });
  } catch {
  }
  const askLazy = w.__zlLazyAsk as ((name: string, cb?: () => void) => void) | undefined;
  if (typeof askLazy === "function" && (w.__ZL as { locationOrigin?: unknown } | undefined)?.locationOrigin !== "virtual") {
    let loadP: Promise<void> | null = null;
    const ensureSwShim = (): Promise<void> =>
      (loadP ??= new Promise((resolve) => askLazy("swshim", resolve)));
    const nsRec = NS as unknown as Record<string, unknown>;
    for (const m of ["register", "getRegistration", "getRegistrations"] as const) {
      const stub = function (this: unknown, ...args: unknown[]): Promise<unknown> {
        return ensureSwShim().then(() => {
          const fn = nsRec[m] as ((...a: unknown[]) => unknown) | undefined;
          return typeof fn === "function" && fn !== stub ? fn.apply(this, args) : undefined;
        });
      };
      try {
        Object.defineProperty(nsRec, m, { value: stub, configurable: true, writable: true });
      } catch {
      }
    }
    try {
      const readyGetter = function () {
        return ensureSwShim().then(() => {
          const desc = Object.getOwnPropertyDescriptor(nsRec, "ready");
          return desc && desc.get !== readyGetter ? nsRec.ready : new Promise(() => {});
        });
      };
      Object.defineProperty(nsRec, "ready", {
        configurable: true,
        get: readyGetter,
      });
    } catch {
    }
  }
 }
}

}
