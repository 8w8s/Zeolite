import { NativeURL } from "./anchorshim";
import { applyLocMap } from "./locmap";
import { evalSub, installToString, nativeGetter, nativeMethod } from "./native";
import { inertServiceWorker } from "./siteid";
import { applyVloc } from "./vloc";
type AnyRecord = Record<string, any>;

export const isChallengePath = (u: unknown): boolean =>
  typeof u === "string" && u.includes("/cdn-cgi/challenge-platform/");

export function hookVerbatimParent(parent: AnyRecord, child: AnyRecord, real: string): void {
  try {
    if (!child || child === parent || "__ZL" in child || "__zlP" in child || child.__zlVerbPar) return;
    const href = child.location?.href;
    if (typeof href !== "string" || !href || href === "about:blank" || href === "about:srcdoc" || isChallengePath(href)) return;
    const npPar = parent.__zlNativePM as ((...a: unknown[]) => void) | undefined;
    if (typeof npPar !== "function" || !real) return;
    type ChildInvoke = (fn: (...a: unknown[]) => void, tgt: unknown, args: unknown[]) => void;
    let childInvoke: ChildInvoke | null = null;
    if (typeof child.Function === "function") {
      childInvoke = (child.Function as FunctionConstructor)("fn", "t", "a", "return fn.apply(t,a)") as unknown as ChildInvoke;
    }
    if (!childInvoke) return;
    const inv = (...a: unknown[]) => childInvoke!(npPar, parent, a);
    const parentPx = proxyOf(parent, senderPm(parent, inv, real), real, child);
    Object.defineProperty(child, "parent", {
      get: nativeGetter("parent", () => parentPx) ?? (() => parentPx),
      configurable: true,
      enumerable: true,
    });
    Object.defineProperty(child, "__zlVerbPar", { value: 1, configurable: true, enumerable: false });
  } catch {}
}

export function hookSubcontext(parent: AnyRecord, child: AnyRecord, opaque = false): void {
  try {
    const href = child.location?.href;
    // Do not inherit the parent's virtual origin into a real proxied child
    // document that carries its own __ZL init mark or /j/ route.
    if (
      "__zlP" in child ||
      "__ZL" in child ||
      Symbol.for("__zlVerbatim") in child ||
      typeof href !== "string" ||
      isChallengePath(href) ||
      (!opaque && /^https?:\/\/[^/]+\/j\//.test(href))
    )
      return;
    if (!("__zlVO" in child)) {
      if (opaque) {
        Object.defineProperty(child, "__zlVO", { value: "null", configurable: true });
      } else {
        const voGet = () => parent.__zlVO;
        (voGet as AnyRecord).__zlInherited = 1;
        Object.defineProperty(child, "__zlVO", { get: voGet, configurable: true });
      }
    }
    const parentVirtual =
      opaque || (parent.__ZL as { locationOrigin?: unknown } | undefined)?.locationOrigin === "virtual";
    if (!("__zl" in child)) applyVloc(child, undefined, parentVirtual && !opaque ? "virtual" : undefined);
    applyLocMap(child);
    if (parentVirtual) {
      const originVal = (): string => {
        if (opaque) return "null";
        const pvo = parent.__zlVO;
        return typeof pvo === "string" && pvo ? pvo : String(child.location?.origin ?? "");
      };
      const patchOrig = (target: object | null): void => {
        if (!target) return;
        try {
          const d = Object.getOwnPropertyDescriptor(target, "origin");
          if (d && d.configurable && typeof d.get === "function") {
            Object.defineProperty(target, "origin", {
              configurable: true,
              enumerable: d.enumerable,
              get: nativeGetter("origin", originVal) ?? originVal,
            });
          }
        } catch {
        }
      };
      patchOrig(Object.getPrototypeOf(child) as object | null);
      patchOrig(child);
      if (!("__zlSwCtl" in child) && parent.__zlSwCtl) {
        try {
          Object.defineProperty(child, "__zlSwCtl", {
            value: parent.__zlSwCtl,
            configurable: true,
            enumerable: false,
          });
        } catch {
        }
      }
      inertServiceWorker(child);
      if (opaque) {
        try {
          const fd = Object.getOwnPropertyDescriptor(child, "frameElement");
          if (fd?.configurable) {
            const nullFe = () => null;
            Object.defineProperty(child, "frameElement", {
              configurable: true,
              enumerable: fd.enumerable,
              get: nativeGetter("frameElement", nullFe) ?? nullFe,
            });
          }
        } catch {
        }
      }
      const esub = evalSub(parent);
      if (esub && (parent.__zlPerfStack || (parent.__ZL as { perfStack?: unknown } | undefined)?.perfStack === "on")) {
        esub.applyPerfStackShim(child);
      }
    }
    const rg = () => parent.__zlRG;
    Object.defineProperty(child, "__zlRG", { configurable: true, get: rg });
    const esub = evalSub(parent);
    if (esub) {
      esub.installRuntimeEvalHooks(child, true, rg);
      esub.installIEval(child, true, rg);
    }
    if (parentVirtual && !child.__zlSubMsg) {
      try {
        Object.defineProperty(child, "__zlSubMsg", { value: 1, configurable: true, enumerable: false });
      } catch {}
      const realOrigin = (() => {
        try {
          const po = String((parent.location as Location | undefined)?.origin ?? "");
          if (po && po !== "null") return po;
        } catch {}
        try { return String((child.location as Location | undefined)?.origin ?? ""); } catch { return ""; }
      })();
      applyPostMessage(child, false, realOrigin || undefined);
      const npPar = parent.__zlNativePM as ((...a: unknown[]) => void) | undefined;
      let parentPx: AnyRecord | undefined;
      if (typeof npPar === "function" && realOrigin) {
        type ChildInvoke = (fn: (...a: unknown[]) => void, tgt: unknown, args: unknown[]) => void;
        let childInvoke: ChildInvoke | null = null;
        try {
          if (typeof child.Function === "function") {
            childInvoke = (child.Function as FunctionConstructor)("fn", "t", "a", "return fn.apply(t,a)") as unknown as ChildInvoke;
          }
        } catch {}
        const inv = childInvoke
          ? (...a: unknown[]) => childInvoke!(npPar, parent, a)
          : (...a: unknown[]) => npPar.apply(parent, a);
        parentPx = proxyOf(parent, senderPm(parent, inv, realOrigin));
        try {
          Object.defineProperty(child, "parent", {
            get: nativeGetter("parent", () => parentPx) ?? (() => parentPx),
            configurable: true,
            enumerable: true,
          });
          parentProxies.set(parent, parentPx);
        } catch {}
      }
      if (realOrigin && typeof child.addEventListener === "function") {
        const natAdd = (child.addEventListener as (...a: unknown[]) => unknown).bind(child);
        const natRem = typeof child.removeEventListener === "function"
          ? (child.removeEventListener as (...a: unknown[]) => unknown).bind(child)
          : null;
        const relabelSub = (ev: unknown): unknown => {
          const e = ev as { origin?: unknown; source?: unknown } | null;
          if (!e) return ev;
          if (e.origin === realOrigin) {
            const vo =
              e.source === parent && typeof parent.__zlVO === "string" && parent.__zlVO
                ? parent.__zlVO
                : child.__zlVO;
            if (typeof vo === "string" && vo) {
              try { Object.defineProperty(e, "origin", { get: nativeGetter("origin", () => vo)!, configurable: true }); } catch {}
            }
          }
          if (parentPx && e.source === parent) {
            try { Object.defineProperty(e, "source", { get: nativeGetter("source", () => parentPx)!, configurable: true }); } catch {}
          }
          return ev;
        };
        const fwd = new WeakMap<object, (this: unknown, ev: unknown) => unknown>();
        const isL = (l: unknown): l is object =>
          typeof l === "function" || (!!l && typeof (l as { handleEvent?: unknown }).handleEvent === "function");
        const addW = function (...a: unknown[]): unknown {
          if (a[0] === "message" && isL(a[1])) {
            const orig = a[1] as object;
            let f = fwd.get(orig);
            if (!f) {
              f = function (this: unknown, ev: unknown) {
                const r = relabelSub(ev);
                if (typeof orig === "function") (orig as (e: unknown) => unknown).call(this, r);
                else (orig as { handleEvent: (e: unknown) => unknown }).handleEvent(r);
              };
              fwd.set(orig, f);
            }
            return natAdd(a[0], f, a[2]);
          }
          return natAdd(...a);
        };
        try { Object.defineProperty(child, "addEventListener", { value: addW, configurable: true }); } catch {}
        if (natRem) {
          const remW = function (...a: unknown[]): unknown {
            const f = a[0] === "message" && isL(a[1]) ? fwd.get(a[1] as object) : undefined;
            return natRem(a[0], f ?? a[1], a[2]);
          };
          try { Object.defineProperty(child, "removeEventListener", { value: remW, configurable: true }); } catch {}
        }
        let onmsg: ((ev: unknown) => unknown) | null = null;
        let armed = false;
        try {
          Object.defineProperty(child, "onmessage", {
            configurable: true,
            enumerable: true,
            get: () => onmsg,
            set: (fn: unknown) => {
              onmsg = typeof fn === "function" ? (fn as (e: unknown) => unknown) : null;
              if (onmsg && !armed) {
                armed = true;
                try { natAdd("message", (ev: unknown) => onmsg?.call(child, relabelSub(ev)), false); } catch { armed = false; }
              }
            },
          });
        } catch {}
      }
    }
    installToString(child);
  } catch {
  }
}

const childProxies = new WeakMap<object, AnyRecord>();
const parentProxies = new WeakMap<object, AnyRecord>();
const SLOT = "__zlCP";

export function childProxyOf(child: unknown, real: string): AnyRecord | undefined {
  const c = child as AnyRecord | null;
  if (!c || typeof c !== "object") return undefined;
  try {
    const m = c[SLOT] as AnyRecord | undefined;
    const hit = m?.get?.(real) as AnyRecord | undefined;
    if (hit) return hit;
  } catch {}
  return childProxies.get(c) ?? parentProxies.get(c);
}

export function mintChildProxy(
  real: string,
  child: unknown,
): AnyRecord | undefined {
  const c = child as AnyRecord | null;
  if (!c || typeof c !== "object") return undefined;
  let m: AnyRecord | undefined;
  try {
    m = c[SLOT] as AnyRecord | undefined;
  } catch {
    return undefined;
  }
  if (!m || typeof m.get !== "function") {
    m = new Map<string, AnyRecord>();
    try {
      Object.defineProperty(c, SLOT, { value: m, configurable: true });
    } catch {
      m = undefined;
    }
  }
  const cached = (m?.get(real) as AnyRecord | undefined) ?? childProxies.get(c);
  if (cached) { if (m) m.set(real, cached); return cached; }

  const ownVo = gateVO(c);
  const stashless = typeof c.__zlNativePM !== "function" && typeof ownVo !== "string";
  let np: ((...a: unknown[]) => void) | undefined;
  try {
    np = c.__zlNativePM;

    if (typeof np !== "function" && typeof ownVo !== "string") {
      np = c.postMessage as ((...a: unknown[]) => void) | undefined;
    }
  } catch {
    return undefined;
  }
  if (typeof np !== "function") return undefined;
  const livePm = (...a: unknown[]): void => {
    let fn: ((...x: unknown[]) => void) | undefined;
    try {
      fn = typeof c.__zlNativePM === "function"
        ? (c.__zlNativePM as (...x: unknown[]) => void)
        : (c.postMessage as ((...x: unknown[]) => void) | undefined);
    } catch {}
    if (typeof fn === "function") fn.apply(c, a);
    else np!.apply(c, a);
  };
  const px = proxyOf(c, senderPm(c, livePm, real));
  if (m) m.set(real, px);
  childProxies.set(c, px);
  if (stashless) {
    if (stashlessMinted.size >= 8) stashlessMinted.clear();
    stashlessMinted.set(real, px);
  }
  return px;
}

const stashlessMinted = new Map<string, AnyRecord>();
const rchProxies = new Map<string, AnyRecord>();

export function rchProxyOf(id: string): AnyRecord | undefined {
  return rchProxies.get(id);
}

function noteRchProxy(el: AnyRecord, px: AnyRecord): void {
  try {
    const src = String(el.getAttribute?.("src") ?? el.src ?? "");
    const m = src.match(/\/rch\/([^/?#]+)\//);
    let key = m ? m[1] : "";
    if (!key) {
      const id = String(el.id ?? "");
      const im = id.match(/^cf-chl-widget-([a-z0-9]+)$/i);
      if (im) key = im[1];
    }
    if (!key) return;
    if (rchProxies.size >= 64 && !rchProxies.has(key)) {
      const oldest = rchProxies.keys().next().value;
      if (oldest !== undefined) rchProxies.delete(oldest);
    }
    rchProxies.set(key, px);
  } catch {}
}

export function onlyStashlessProxy(real: string): AnyRecord | undefined {
  return stashlessMinted.size === 1 ? stashlessMinted.get(real) : undefined;
}

const proxyTargets = new WeakMap<object, AnyRecord>();
const unwrapProxy = (v: unknown): unknown =>
  v && typeof v === "object" ? (proxyTargets.get(v) ?? v) : v;

const notChild = new WeakMap<object, WeakSet<object>>();
const trackedShadows = new WeakMap<object, Set<WeakRef<AnyRecord>>>();

export function recordShadowRoot(w: AnyRecord, root: AnyRecord): void {
  if (!w || !root || typeof WeakRef !== "function") return;
  let s = trackedShadows.get(w);
  if (!s) trackedShadows.set(w, s = new Set());
  s.add(new WeakRef(root));
}

export function childProxyByFrame(w: AnyRecord, real: string, src: unknown): AnyRecord | undefined {
  const hit = childProxyOf(src, real);
  if (hit) return hit;
  if (!src || typeof src !== "object" || src === w) return undefined;
  if (notChild.get(w)?.has(src)) return undefined;
  try {
    const p = (src as AnyRecord).parent;
    if (p === w || unwrapProxy(p) === w || p?.window === w) return mintChildProxy(real, src);
    const ifP = (w.HTMLIFrameElement as { prototype?: object } | undefined)?.prototype;
    const frP = (w.HTMLFrameElement as { prototype?: object } | undefined)?.prototype;
    const ifG = ifP ? Object.getOwnPropertyDescriptor(ifP, "contentWindow")?.get : undefined;
    const frG = frP ? Object.getOwnPropertyDescriptor(frP, "contentWindow")?.get : undefined;
    const scanFrames = (root: AnyRecord): AnyRecord | undefined => {
      if (typeof root.querySelectorAll !== "function") return undefined;
      for (const el of root.querySelectorAll("iframe,frame") as Iterable<AnyRecord>) {
        try {
          const cw = (ifP && ifG && Object.prototype.isPrototypeOf.call(ifP, el)
            ? ifG.call(el)
            : frP && frG && Object.prototype.isPrototypeOf.call(frP, el)
              ? frG.call(el)
              : el.contentWindow) as AnyRecord | null | undefined;
          if (cw === src || unwrapProxy(cw) === src || cw?.window === src) return mintChildProxy(real, src);
        } catch {}
      }
      return undefined;
    };
    const shadowHooked = Boolean(((w.Element as AnyRecord | undefined)?.prototype?.attachShadow as AnyRecord | undefined)?.__zlShadow);
    const seen = new Set<object>();
    const find = (root: AnyRecord): AnyRecord | undefined => {
      const direct = scanFrames(root);
      if (direct) return direct;
      if (shadowHooked) return undefined;
      for (const el of root.querySelectorAll("*") as Iterable<AnyRecord>) {
        let sr: unknown;
        try { sr = el.shadowRoot; } catch { continue; }
        if (sr && typeof sr === "object" && !seen.has(sr)) {
          seen.add(sr);
          const m = find(sr as AnyRecord);
          if (m) return m;
        }
      }
      return undefined;
    };
    let found = w.document ? find(w.document as AnyRecord) : undefined;
    if (!found && shadowHooked) {
      const refs = trackedShadows.get(w);
      if (refs) {
        for (const ref of refs) {
          const sr = ref.deref();
          if (!sr) { refs.delete(ref); continue; }
          found = scanFrames(sr);
          if (found) break;
        }
      }
    }
    if (!found) {
      let ns = notChild.get(w);
      if (!ns) notChild.set(w, ns = new WeakSet());
      ns.add(src);
    }
    return found;
  } catch {
    return undefined;
  }
}

function gateVO(t: AnyRecord): unknown {
  const d = Object.getOwnPropertyDescriptor(t, "__zlVO");
  if (d && d.get && (d.get as AnyRecord).__zlInherited) return undefined;
  return t.__zlVO;
}

function foreignOrigin(t: unknown, real: string): string {
  if (typeof t !== "string" || t === "*" || t === "/" || t === real) return "";
  try {
    const o = new NativeURL(t).origin;
    return o === real ? "" : o;
  } catch {
    return "";
  }
}

function senderPm(
  target: AnyRecord,
  native: (...a: unknown[]) => void,
  real: string,
  sender?: AnyRecord,
): (msg: unknown, a2: unknown, a3: unknown) => void {
  let invoke: (t: AnyRecord, a: unknown[]) => void = (t, a) => { native.apply(t, a); };
  if (sender) {
    try {
      const Fn = sender.Function as ((...a: string[]) => (...x: unknown[]) => void) | undefined;
      if (typeof Fn === "function") {
        const tramp = Fn("n", "t", "a", "return n.apply(t, a);");
        invoke = (t, a) => { tramp(native, t, a); };
      }
    } catch {}
  }

  const resolve = (origin: string | undefined, hasPorts: boolean): string | undefined | null => {
    let to = origin;

    if (typeof origin !== "string" && hasPorts) to = real;
    const want = foreignOrigin(origin, real);
    if (want) {
      const vo = gateVO(target);
      if (typeof vo === "string" && vo && want !== vo) return null;
      to = real;
    }
    return to;
  };
  return function (msg, a2, a3) {

    if (a2 && typeof a2 === "object" && !Array.isArray(a2)) {
      const opts = a2 as { targetOrigin?: unknown };
      const origin = typeof opts.targetOrigin === "string" ? opts.targetOrigin : undefined;
      const to = resolve(origin, false);
      if (to === null) return;
      invoke(target, [msg, { ...opts, targetOrigin: to ?? "/" }]);
      return;
    }
    const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
    const to = resolve(origin, Array.isArray(a2));
    if (to === null) return;
    const ports = typeof a2 === "string" ? a3 : a2;
    if (Array.isArray(ports)) invoke(target, [msg, to, ports]);
    else invoke(target, [msg, to]);
  };
}

function proxyOf(
  target: AnyRecord,
  pm: (msg: unknown, a2: unknown, a3: unknown) => void,
  real?: string,
  owner?: AnyRecord,
): AnyRecord {
  const send = nativeMethod(pm, "postMessage", 1, target);
  const subProxies = real ? new WeakMap<object, AnyRecord>() : null;
  const px: AnyRecord = new Proxy(target, {
    get(t: AnyRecord, p: string | symbol): unknown {
      if (p === "postMessage") return send;
      if (p === "location") {
        try {
          const zl = (t as AnyRecord).__zl;
          if (zl && typeof zl === "object") return zl;
        } catch {}
      }
      if (p === "top") {
        const zlTop = (t as Record<PropertyKey, unknown>)[Symbol.for("__zlTop")];
        if (zlTop) return zlTop;
      }
      if (p === "parent") {
        const zlPar = (t as Record<PropertyKey, unknown>)[Symbol.for("__zlParent")];
        if (zlPar) return zlPar;
      }
      const d = Reflect.getOwnPropertyDescriptor(t, p);
      const v = Reflect.get(t, p, t);
      if ((p === "frames" || p === "self" || p === "window") && v === t) return px;
      if (subProxies && v && typeof v === "object" && v !== t && v !== owner) {
        let np: unknown;
        try { np = (v as AnyRecord).__zlNativePM; } catch {}
        if (typeof np === "function") {
          let sp = subProxies.get(v as object);
          if (!sp) {
            sp = proxyOf(v as AnyRecord, senderPm(v as AnyRecord, np as (...a: unknown[]) => void, real!), real, owner);
            subProxies.set(v as object, sp);
          }
          return sp;
        }
      }
      if (typeof v !== "function") return v;

      const pd = Object.getOwnPropertyDescriptor(v, "prototype");
      if ((d && !d.configurable) || (pd && !pd.writable)) return v;
      return (v as (...a: unknown[]) => unknown).bind(t);
    },

    getOwnPropertyDescriptor(t: AnyRecord, p: string | symbol): PropertyDescriptor | undefined {
      const d = Reflect.getOwnPropertyDescriptor(t, p);
      if (p === "postMessage" && d && (d.configurable || d.writable)) {
        return { value: send, writable: d.writable ?? true, enumerable: d.enumerable, configurable: d.configurable };
      }
      return d;
    },

    set(t: AnyRecord, p: string | symbol, v: unknown): boolean {
      return Reflect.set(t, p, v, t);
    },
  });
  proxyTargets.set(px, target);
  return px;
}

function rewriteOptions(
  a2: unknown,
  real: string,
  vo?: unknown,
): AnyRecord | null | undefined {
  if (!a2 || typeof a2 !== "object" || Array.isArray(a2)) return undefined;
  const o = a2 as { targetOrigin?: unknown };
  const want = foreignOrigin(o.targetOrigin, real);
  if (!want) return undefined;
  if (typeof vo === "string" && vo && want !== vo) return null;
  return { ...o, targetOrigin: real };
}

const pmPatched = new WeakSet<object>();

function ownPm(
  target: AnyRecord,
  native: (...a: unknown[]) => void,
  real: string,
  readVo: () => unknown,
): (...args: unknown[]) => void {
  return function (...args: unknown[]): void {
    const a2 = args[1];
    const a3 = args[2];
    const vo = readVo();
    const ro = rewriteOptions(a2, real, vo);
    if (ro === null) return;
    if (ro) {
      native.call(target, args[0], ro);
      return;
    }
    const origin = typeof a2 === "string" ? a2 : typeof a3 === "string" ? a3 : undefined;
    const want = foreignOrigin(origin, real);
    if (want) {
      if (typeof vo === "string" && vo && want !== vo) return;
      const ports = typeof a2 === "string" ? a3 : a2;
      if (Array.isArray(ports)) native.call(target, args[0], real, ports);
      else native.call(target, args[0], real);
      return;
    }
    native.apply(target, args);
  };
}

export function patchRawChildPm(c: AnyRecord, real: string): void {
  if (pmPatched.has(c)) return;
  const native = c.postMessage as ((...a: unknown[]) => void) | undefined;
  if (typeof native !== "function") return;
  const shim = nativeMethod(ownPm(c, native, real, () => gateVO(c)), "postMessage", 1, c);
  try {
    Object.defineProperty(c, "postMessage", { value: shim, configurable: true });
    pmPatched.add(c);
  } catch {
  }
}

export function patchParentPm(pw: AnyRecord, real: string): boolean {
  let native: unknown;
  try {
    native = pw.postMessage;
  } catch {
    return false;
  }
  if (typeof native !== "function") return false;
  const np = native as (...a: unknown[]) => void;
  if ((np as AnyRecord).__zlPPM) return false;
  const pm = senderPm(pw, np, real) as ((...a: unknown[]) => void) & AnyRecord;
  const shim = nativeMethod(pm, "postMessage", 1, pw) as ((...a: unknown[]) => void) & AnyRecord;
  shim.__zlPPM = 1;
  try {
    Object.defineProperty(pw, "postMessage", { value: shim, configurable: true });
  } catch {
    return false;
  }
  return true;
}

export function patchAncestorPm(w: AnyRecord, real: string): void {
  const seen = new Set<unknown>();
  const pick = [(x: AnyRecord) => x.parent, (x: AnyRecord) => x.top];
  for (const get of pick) {
    let a: AnyRecord | undefined;
    try {
      a = get(w) as AnyRecord | undefined;
    } catch {
      a = undefined;
    }
    if (!a || (a as unknown) === (w as unknown) || seen.has(a)) continue;
    seen.add(a);
    patchParentPm(a, real);
  }
}

function applyChildWindowShim(w: AnyRecord, real: string, rawIdentity = false): void {
  const hookedLoad = new WeakSet<object>();
  const wrap = (child: unknown): unknown => {
    const c = child as AnyRecord | null;
    if (!c || typeof c !== "object") return child;
    hookSubcontext(w, c);
    if (!rawIdentity) hookVerbatimParent(w, c, real);
    if (rawIdentity) {

      patchRawChildPm(c, real);
      return child;
    }
    const px = mintChildProxy(real, c);
    if (px) return px;
    patchRawChildPm(c, real);
    return child;
  };
  const shadow = (ctorName: string): void => {
    const proto = (w[ctorName] as AnyRecord | undefined)?.prototype as AnyRecord | undefined;
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, "contentWindow");
    if (!d || !d.configurable || typeof d.get !== "function") return;
    if ((d.get as AnyRecord).__zlCW) return;
    const orig = d.get as (this: AnyRecord) => unknown;
    const run = function (this: AnyRecord): unknown {
      if (!rawIdentity && !hookedLoad.has(this) && typeof this.addEventListener === "function") {
        hookedLoad.add(this);
        try {
          this.addEventListener("load", () => {
            try {
              const cw = orig.call(this);
              if (cw && typeof cw === "object") hookVerbatimParent(w, cw as AnyRecord, real);
            } catch {}
          });
        } catch {}
      }
      try {
        const res = wrap(orig.call(this));
        if (!rawIdentity && res && typeof res === "object") noteRchProxy(this, res as AnyRecord);
        return res;
      } catch {
        return orig.call(this);
      }
    };
    const get = nativeGetter("contentWindow", run) ?? run;
    (get as AnyRecord).__zlCW = 1;
    try {
      Object.defineProperty(proto, "contentWindow", { get, configurable: true });
    } catch {
    }
    const cd = Object.getOwnPropertyDescriptor(proto, "contentDocument");
    if (cd?.configurable && typeof cd.get === "function" && !(cd.get as AnyRecord).__zlCD) {
      const origDoc = cd.get as (this: AnyRecord) => unknown;
      const runDoc = function (this: AnyRecord): unknown {
        try { const cw = orig.call(this); if (cw && typeof cw === "object") hookSubcontext(w, cw as AnyRecord); } catch {}
        return origDoc.call(this);
      };
      const getDoc = nativeGetter("contentDocument", runDoc) ?? runDoc;
      (getDoc as AnyRecord).__zlCD = 1;
      try { Object.defineProperty(proto, "contentDocument", { get: getDoc, configurable: true }); } catch {}
    }
  };
  shadow("HTMLIFrameElement");
  shadow("HTMLFrameElement");
}

export function applySenderShim(w: AnyRecord, rawIdentity = false): void {
  let real = "";
  try {
    real = (w.location as Location | undefined)?.origin ?? "";
  } catch {
    return;
  }
  if (!real) return;

  applyChildWindowShim(w, real, rawIdentity);
  let pw: AnyRecord | undefined;
  let np: ((...a: unknown[]) => void) | undefined;
  try {
    pw = w.parent as AnyRecord | undefined;
  } catch {
    return;
  }
  if (!pw || (pw as unknown) === (w as unknown) || proxyTargets.has(pw)) return;
  if (rawIdentity) {
    // gsign: raw mode keeps the ancestor handles themselves native so page
    // identity checks still hold, but the send path cannot stay native. A raw
    // realm computes its targetOrigin from the virtual location, the real
    // ancestor origin is the engine origin, and the browser drops the post with
    // no error and no trace. The botguard frame handshake is exactly that post.
    patchAncestorPm(w, real);
    return;
  }
  try {
    np = pw.__zlNativePM as ((...a: unknown[]) => void) | undefined;
  } catch {
    return;
  }
  if (typeof np !== "function") return;
  try {
    const a = gateVO(w);
    const b = pw.__zlVO;
    if (typeof a === "string" && a.length > 0 && a === b) {
      // Same virtual origin: parent already owns ownPm on postMessage, so keep
      // w.parent native so child.parent === parent and child.top === child.parent.
      return;
    }
  } catch {
  }
  const target = pw;
  // Build the parent proxy in this child's own realm (never shared via
  // target.__zlCP), otherwise Chromium stamps MessageEvent.source with the
  // first sibling iframe's realm for every later sibling's parent.postMessage.
  const parentPx = proxyOf(target, senderPm(target, np, real, w), real, w);
  try {
    Object.defineProperty(w, "parent", {

      get: nativeGetter("parent", () => parentPx) ?? (() => parentPx),
      configurable: true,
      enumerable: true,
    });
    parentProxies.set(pw, parentPx);
  } catch {
  }
}

export function applyPostMessage(w: AnyRecord, rawIdentity = false, realOverride?: string): void {
  const native = w.postMessage as ((...a: unknown[]) => void) | undefined;
  if (typeof native !== "function") return;
  let real = realOverride ?? "";
  if (!real) {
    try {
      real = (w.location as Location | undefined)?.origin ?? "";
    } catch {
      return;
    }
  }
  if (!real || real === "null") {
    try {
      const po = ((w.parent as AnyRecord | undefined)?.location as Location | undefined)?.origin ?? "";
      if (po && po !== "null") real = po;
    } catch {}
  }
  if (!real) return;

  try {
    Object.defineProperty(w, "__zlNativePM", {
      value: native,
      configurable: true,
    });
  } catch {

  }
  try {
    Object.defineProperty(w, "postMessage", {
      value: nativeMethod(ownPm(w, native, real, () => w.__zlVO), "postMessage", 1, w),
      configurable: true,
    });
  } catch {
  }

  applySenderShim(w, rawIdentity);
}
