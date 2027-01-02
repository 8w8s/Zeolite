import { NativeURL } from "./anchorshim";
import { evalBridge, markNative, nativeGetter } from "./native";

// captured before this module patches anything
const NATIVE_FUNCTION = Function;
import { applyPerfStackShim } from "./perfstack";

function installAncestorStandIn(w: Record<string, unknown>, ancPath?: string): void {
  type PLoc = {
    href: string;
    origin: string;
    protocol: string;
    host: string;
    hostname: string;
    port: string;
    pathname: string;
    search: string;
    hash: string;
    assign(u: string): void;
    replace(u: string): void;
    reload(): void;
  };
  let zlWin: Record<string, unknown> | undefined;
  let parentReadable = false;
  let swAnc: [string, string, string] | null = null;
  const voOf = (): string | null => {
    const m = w.__zlVO;
    if (typeof m !== "string" || m === "") return null;
    try {
      const URLCtor = evalBridge(w)?.NativeURL ?? NativeURL;
      const u = new URLCtor(m);
      return /^https?:$/.test(u.protocol) ? u.origin : null;
    } catch {
      return null;
    }
  };
  try {
    let natParentLoc: PLoc | undefined;
    const natParent = w.parent as Record<string, unknown> | undefined;
    if (!natParent || (natParent as object) === (w as object)) return;
    try {
      natParentLoc = natParent.location as PLoc | undefined;
      parentReadable = !!natParentLoc && typeof natParentLoc.href === "string";
    } catch {
      natParentLoc = undefined;
    }
    if (!parentReadable) {
      // cross-origin parent: stand in with the virtual origin
      const nav = (u: string): void => {
        try {
          natParent.location = u;
        } catch {
        }
      };
      natParentLoc = {
        pathname: "/",
        search: "",
        hash: "",
        set href(v: string) {
          nav(v);
        },
        assign: nav,
        replace: nav,
        reload(): void {},
      } as unknown as PLoc;
    }
    if (!natParentLoc) return;
    const parentZl = (): Record<string, unknown> | null => {
      try {
        const pz = natParent.__zl as Record<string, unknown> | undefined;
        if (pz && typeof pz.href === "string") return pz;
      } catch {
      }
      return null;
    };

    if (typeof ancPath === "string" && ancPath.startsWith("/")) {
      try {
        const URLCtor = evalBridge(w)?.NativeURL ?? NativeURL;
        const u = new URLCtor(ancPath, "https://zl-anc.invalid");
        swAnc = [u.pathname, u.search, u.hash];
      } catch {
      }
    }
    const pPath = (): string => {
      if (swAnc) return swAnc[0] + swAnc[1] + swAnc[2];
      const pz = parentZl();
      if (pz) {
        return (
          (typeof pz.pathname === "string" ? pz.pathname : natParentLoc.pathname) +
          (typeof pz.search === "string" ? pz.search : natParentLoc.search) +
          (typeof pz.hash === "string" ? pz.hash : natParentLoc.hash)
        );
      }
      return natParentLoc.pathname + natParentLoc.search + natParentLoc.hash;
    };
    const hostOf = (vo: string): string => vo.slice(vo.indexOf("//") + 2);

    const zlLoc = {
      get href(): string {
        const vo = voOf();
        return vo !== null ? vo + pPath() : natParentLoc.href;
      },
      set href(v: string) {
        natParentLoc.href = v;
      },
      get origin(): string {
        return voOf() ?? natParentLoc.origin;
      },
      get protocol(): string {
        const vo = voOf();
        return vo !== null ? vo.split("//")[0] : natParentLoc.protocol;
      },
      get host(): string {
        const vo = voOf();
        return vo !== null ? hostOf(vo) : natParentLoc.host;
      },
      get hostname(): string {
        const vo = voOf();
        return vo !== null ? hostOf(vo).split(":")[0] : natParentLoc.hostname;
      },
      get port(): string {
        const vo = voOf();
        if (vo === null) return natParentLoc.port;
        const h = hostOf(vo);
        const c = h.indexOf(":");
        return c < 0 ? "" : h.slice(c + 1);
      },
      get pathname(): string {
        if (swAnc) return swAnc[0];
        const pz = parentZl();
        return pz && typeof pz.pathname === "string" ? pz.pathname : natParentLoc.pathname;
      },
      get search(): string {
        if (swAnc) return swAnc[1];
        const pz = parentZl();
        return pz && typeof pz.search === "string" ? pz.search : natParentLoc.search;
      },
      get hash(): string {
        if (swAnc) return swAnc[2];
        const pz = parentZl();
        return pz && typeof pz.hash === "string" ? pz.hash : natParentLoc.hash;
      },
      assign(u: string): void {
        natParentLoc.assign(u);
      },
      replace(u: string): void {
        natParentLoc.replace(u);
      },
      reload(): void {
        natParentLoc.reload();
      },
      get ancestorOrigins(): unknown {
        const pz = parentZl();
        if (pz && pz.ancestorOrigins !== undefined) return pz.ancestorOrigins;
        return [];
      },
      toString(): string {
        return (this as { href: string }).href;
      },
    } as unknown as Record<string, unknown>;
    try {
      const lp =
        (natParent.Location as { prototype?: object } | undefined)?.prototype ??
        (w.Location as { prototype?: object } | undefined)?.prototype;
      if (lp) Object.setPrototypeOf(zlLoc, lp);
    } catch {}
    if (parentReadable) {
      const kLoc = Symbol.for("__zlLocation");
      const kTop = Symbol.for("__zlTop");
      const kPar = Symbol.for("__zlParent");
      const kEval = Symbol.for("__zlEval");
      const pm = (msg: unknown, targetOrigin: string, ...rest: unknown[]): void => {
        (natParent.postMessage as ((...a: unknown[]) => void) | undefined)?.call(
          natParent,
          msg,
          targetOrigin,
          ...rest,
        );
      };
      const isHiddenZlProp = (p: string | symbol): boolean => {
        if (typeof p === "string") return p.startsWith("__zl") || p.startsWith("__ZL");
        const d = p.description;
        return typeof d === "string" && (d.startsWith("__zl") || d.startsWith("__ZL"));
      };
      let zlDocCache: { raw: object; proxy: object } | null = null;
      const wrapParentDoc = (rawDoc: unknown): unknown => {
        if (!rawDoc || typeof rawDoc !== "object" || !("defaultView" in rawDoc)) return rawDoc;
        if (zlDocCache && zlDocCache.raw === rawDoc) return zlDocCache.proxy;
        const proxy = new Proxy(rawDoc as object, {
          get(dt, dp) {
            if (dp === "defaultView") return zlWin;
            if (dp === "location" || dp === kLoc) return zlLoc;
            const v = Reflect.get(dt, dp, dt);
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(dt) : v;
          },
          set(dt, dp, v) {
            if (dp === "location" || dp === kLoc) {
              natParentLoc.href = String(v);
              return true;
            }
            return Reflect.set(dt, dp, v, dt);
          },
        });
        zlDocCache = { raw: rawDoc as object, proxy };
        return proxy;
      };
      zlWin = new Proxy(natParent, {
        get(t, prop) {
          if (prop === "location" || prop === kLoc) return zlLoc;
          if (prop === "document") return wrapParentDoc(Reflect.get(t, prop, t));
          if (
            prop === "window" ||
            prop === "self" ||
            prop === "frames" ||
            prop === "parent" ||
            prop === "top" ||
            prop === kTop ||
            prop === kPar
          ) {
            return zlWin;
          }
          if (prop === "postMessage") return pm;
          if (prop === kEval) return Reflect.get(t, kEval, t);
          if (isHiddenZlProp(prop)) return undefined;
          const v = Reflect.get(t, prop, t);
          return typeof v === "function" && !("prototype" in v) ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
        has(t, prop) {
          if (isHiddenZlProp(prop)) return false;
          return Reflect.has(t, prop);
        },
        getOwnPropertyDescriptor(t, prop) {
          if (isHiddenZlProp(prop)) {
            const d = Reflect.getOwnPropertyDescriptor(t, prop);
            return d && !d.configurable ? d : undefined;
          }
          return Reflect.getOwnPropertyDescriptor(t, prop);
        },
        ownKeys(t) {
          return Reflect.ownKeys(t).filter((k) => {
            if (!isHiddenZlProp(k)) return true;
            const d = Reflect.getOwnPropertyDescriptor(t, k);
            return !!d && !d.configurable;
          });
        },
        set(t, prop, v) {
          if (prop === "location" || prop === kLoc) {
            natParentLoc.href = String(v);
            return true;
          }
          return Reflect.set(t, prop, v, t);
        },
      }) as Record<string, unknown>;
      try {
        let holder: object | null = w;
        let feDesc: PropertyDescriptor | undefined;
        while (holder) {
          feDesc = Object.getOwnPropertyDescriptor(holder, "frameElement");
          if (feDesc) break;
          holder = Object.getPrototypeOf(holder) as object | null;
        }
        if (feDesc && feDesc.configurable && typeof feDesc.get === "function") {
          const natFeGet = feDesc.get;
          let feCache: { raw: object; proxy: object } | null = null;
          const wrappedFeGet = function (this: unknown): unknown {
            const fe = Reflect.apply(natFeGet, this, []);
            if (!fe || typeof fe !== "object" || !("ownerDocument" in fe)) return fe;
            if (feCache && feCache.raw === fe) return feCache.proxy;
            const proxy = new Proxy(fe as object, {
              get(ft, fp) {
                if (fp === "ownerDocument") return wrapParentDoc(Reflect.get(ft, fp, ft));
                const v = Reflect.get(ft, fp, ft);
                return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(ft) : v;
              },
            });
            feCache = { raw: fe as object, proxy };
            return proxy;
          };
          Object.defineProperty(holder!, "frameElement", {
            configurable: true,
            enumerable: feDesc.enumerable,
            get: nativeGetter("frameElement", wrappedFeGet) ?? wrappedFeGet,
          });
        }
      } catch {}
    } else {
      zlWin = {
        get location(): unknown {
          return zlLoc;
        },
        set location(v: unknown) {
          natParentLoc.href = String(v);
        },
        closed: false,
        length: 0,
        postMessage(msg: unknown, targetOrigin: string, ...rest: unknown[]): void {
          (natParent.postMessage as ((...a: unknown[]) => void) | undefined)?.call(
            natParent,
            msg,
            targetOrigin,
            ...rest,
          );
        },
      } as unknown as Record<string, unknown>;
      zlWin.window = zlWin;
      zlWin.self = zlWin;
      zlWin.frames = zlWin;
      zlWin.parent = zlWin;
      zlWin.top = zlWin;
    }
  } catch {
    return;
  }
  const put = () => {
    Object.defineProperty(w, "__zlAnc", { value: zlWin, configurable: true, enumerable: false });
  };
  try {
    if (parentReadable || voOf() || swAnc) {
      put();
    } else {
      // virtual origin lands async; materialize on first read
      Object.defineProperty(w, "__zlAnc", {
        configurable: true,
        enumerable: false,
        get() {
          if (!voOf()) return;
          put();
          return zlWin;
        },
      });
    }
  } catch {
  }
}

function ancList(w: Record<string, unknown>, origin: string): Record<string, unknown> {
  const proto = (w as { DOMStringList?: { prototype?: object } }).DOMStringList?.prototype;
  const obj = (proto && typeof proto === "object" ? Object.create(proto) : {}) as Record<string, unknown>;
  Object.defineProperties(obj, {
    0: { value: origin, enumerable: true, configurable: true },
    length: { value: 1, enumerable: false, configurable: true },
    item: { value: markNative((i: number): string | null => (i === 0 ? origin : null), "item"), enumerable: false, configurable: true },
    contains: { value: markNative((s: string): boolean => s === origin, "contains"), enumerable: false, configurable: true },
  });
  return obj;
}

function installSentinelLocation(w: Record<string, unknown>): void {
  try {
    const LP = (w as { Location?: { prototype?: Record<string, unknown> } }).Location
      ?.prototype;
    if (!LP) return;
    const view = (): Record<string, unknown> | null => {
      const z = (w as { __zl?: Record<string, unknown> }).__zl;
      return z && typeof (z as { href?: unknown }).href === "string" ? z : null;
    };
    const keys = [
      "href", "origin", "protocol", "host", "hostname", "port",
      "pathname", "search", "hash", "ancestorOrigins",
    ];
    for (const k of keys) {
      let nat: ((...a: unknown[]) => unknown) | undefined;
      let natSet: ((v: unknown) => void) | undefined;
      try {
        const d = Object.getOwnPropertyDescriptor(LP, k);
        if (d && typeof d.get === "function") nat = d.get as (...a: unknown[]) => unknown;
        if (d && typeof d.set === "function") natSet = d.set as (v: unknown) => void;
      } catch {
      }
      try {
        const impl = function (this: unknown) {
          const z = view();
          if (k === "ancestorOrigins") {
            const ao = z?.ancestorOrigins as { length?: number } | undefined;
            if (ao && typeof ao.length === "number" && ao.length > 0) return ao;
            const o = z && typeof z.origin === "string" ? z.origin : null;
            if (o) return ancList(w, o);
            return nat ? nat.call(this) : undefined;
          }
          if ((this === w.location || (this && Object.getPrototypeOf(this) === LP)) && z && Object.prototype.hasOwnProperty.call(z, k)) {
            const v = z[k];
            if (v !== undefined) return v;
          }
          return nat ? nat.call(this) : undefined;
        };
        const nd: PropertyDescriptor = {
          configurable: true,
          enumerable: true,
          get: (evalBridge(w)?.nativeGetter ?? nativeGetter)(k, impl) ?? impl,
        };
        if (natSet) nd.set = natSet;
        Object.defineProperty(LP, k, nd);
      } catch {
      }
    }
  } catch {
  }
}

function installSentinelNative(w: Record<string, unknown>): void {
  try {
    const NP = (w as { Navigator?: { prototype?: Record<string, unknown> } }).Navigator
      ?.prototype;
    if (NP && (w as { navigator?: { webdriver?: unknown } }).navigator?.webdriver === true) {
      try {
        const wdGet = () => false;
        Object.defineProperty(NP, "webdriver", { configurable: true, enumerable: true, get: (evalBridge(w)?.nativeGetter ?? nativeGetter)("webdriver", wdGet) ?? wdGet });
      } catch {
      }
    }
  } catch {
  }
  try {
    const c = (w as { chrome?: Record<string, unknown> }).chrome;
    if (c && typeof c === "object" && "runtime" in c) {
      try {
        delete c.runtime;
      } catch {
      }
    }
  } catch {
  }
}

const RENAME_TOKENS =
  /\b(?:location|window|self|globalThis|document|top|parent|URL|documentURI|baseURI)\b/;

const rewrittenTT = new WeakSet<object>();
interface TTOrigEntry {
  src: string;
  frame: boolean;
  sentinel: boolean;
}
const TT_ORIG_SYM = Symbol.for("__zlTTOrig");
const EVAL_NAT_SYM = Symbol.for("__zlEvalNat");
interface EvalNatCache {
  natEval?: (...a: unknown[]) => unknown;
  natCP?: (...a: unknown[]) => unknown;
  natF?: (...a: unknown[]) => unknown;
  subCtors?: Array<[object, string, (...a: unknown[]) => unknown]>;
}
function getEvalNat(w: Record<string, unknown>): EvalNatCache {
  const rec = w as Record<PropertyKey, unknown>;
  const existing = rec[EVAL_NAT_SYM];
  if (existing && typeof existing === "object") return existing as EvalNatCache;
  const cache: EvalNatCache = {};
  try {
    Object.defineProperty(rec, EVAL_NAT_SYM, { value: cache, configurable: true, enumerable: false });
  } catch {
    rec[EVAL_NAT_SYM] = cache;
  }
  return cache;
}
function getTTOrig(w: Record<string, unknown>): WeakMap<object, TTOrigEntry> {
  try {
    let cur: Record<PropertyKey, unknown> = w as unknown as Record<PropertyKey, unknown>;
    for (let i = 0; i < 8; i++) {
      const par = cur.parent as Record<PropertyKey, unknown> | undefined;
      if (!par || par === cur) break;
      try {
        if (TT_ORIG_SYM in par || "__zl" in par || "__ZL" in par) {
          cur = par;
          continue;
        }
      } catch {
        break;
      }
      break;
    }
    const existing = cur[TT_ORIG_SYM];
    if (existing && typeof (existing as WeakMap<object, TTOrigEntry>).get === "function" && typeof (existing as WeakMap<object, TTOrigEntry>).set === "function") {
      return existing as WeakMap<object, TTOrigEntry>;
    }
    const wm = new WeakMap<object, TTOrigEntry>();
    Object.defineProperty(cur, TT_ORIG_SYM, { value: wm, configurable: true, enumerable: false });
    return wm;
  } catch {
    return new WeakMap<object, TTOrigEntry>();
  }
}
const CSP_EVAL_ERR = "Evaluating a string as JavaScript violates this document's Content Security Policy.";

export function installIEval(
  w: Record<string, unknown>,
  frame: boolean,
  rgOf: () => unknown = () => w.__zlRG,
  noEval = false,
): ((...a: unknown[]) => unknown) | null {
  const natCache = getEvalNat(w);
  const nat = natCache.natEval ?? (w.eval as ((...a: unknown[]) => unknown) | undefined);
  if (typeof nat !== "function") return null;
  if (!natCache.natEval) natCache.natEval = nat;
  let remintCP: ((name: string, rules: unknown) => { createScript?: (s: unknown) => unknown } | undefined) | undefined;
  try {
    const tt0 = (w as { trustedTypes?: { createPolicy?: unknown } }).trustedTypes;
    if (typeof tt0?.createPolicy === "function") remintCP = tt0.createPolicy.bind(tt0) as typeof remintCP;
  } catch {
  }
  let remintPolicy: { createScript: (s: unknown) => unknown } | null | undefined;
  let remintSeq = 0;

  const NativeFunction = NATIVE_FUNCTION as unknown as (new (src: unknown) => unknown) | undefined;
  const compiles = (first: unknown, src: string): boolean => {
    if (noEval || remintCP || typeof NativeFunction !== "function" || typeof first !== "string") return true;
    try {
      // compile only, never run: a runtime SyntaxError thrown by the script
      // is not a parse failure and must not re-run it unrewritten.
      Reflect.construct(NativeFunction, [src]);
      return true;
    } catch (e) {
      return !(e instanceof SyntaxError);
    }
  };
  const tryEval = (target: typeof nat, args: unknown[], first: unknown, src: string): unknown => {
    if (first === args[0]) return Reflect.apply(target, w, args);
    if (!compiles(first, src)) return Reflect.apply(target, w, args);
    return Reflect.apply(target, w, [first, ...args.slice(1)]);
  };
  const mn = evalBridge(w)?.markNative ?? markNative;
  const wrapped = mn(new Proxy(nat, {
    apply(target: typeof nat, _thisArg: unknown, args: unknown[]) {
      const rg = rgOf() as ((js: string, frame?: boolean, sentinel?: boolean) => string) | undefined;
      const s = args[0];
      if (noEval) {
        const tt = (w as { trustedTypes?: { isScript?: (v: unknown) => boolean } }).trustedTypes;
        if (typeof s === "string" || tt?.isScript?.(s)) throw new EvalError(CSP_EVAL_ERR);
        return Reflect.apply(target, w, args);
      }
      if (typeof s !== "string") {
        const mySentinel = w.__zlAnc !== undefined;
        const orig = s && typeof s === "object" ? getTTOrig(w).get(s as object) : undefined;
        if (orig && orig.frame === frame && orig.sentinel === mySentinel) {
          return Reflect.apply(target, w, args);
        }
        if (!orig && s && typeof s === "object" && rewrittenTT.has(s as object)) {
          return Reflect.apply(target, w, args);
        }
        try {
          const tt = (w as { trustedTypes?: { isScript?: (v: unknown) => boolean } }).trustedTypes;
          if ((orig || tt?.isScript?.(s)) && typeof rg === "function" && remintCP) {
            const src = orig ? orig.src : String(s);
            if (!orig && src.indexOf("__zlP((") >= 0) return Reflect.apply(target, w, args);
            const renamed = rg(src, frame, mySentinel);
            if (renamed === String(s)) return Reflect.apply(target, w, args);
            if (remintPolicy === undefined) {
              try {
                const p = remintCP("rt-s-" + ++remintSeq, { createScript: (x: unknown) => x });
                remintPolicy = typeof p?.createScript === "function" ? (p as { createScript: (s: unknown) => unknown }) : null;
              } catch {
                remintPolicy = null;
              }
            }
            if (remintPolicy) return tryEval(target, args, remintPolicy.createScript(renamed), renamed);
          }
        } catch {
        }
        return Reflect.apply(target, w, args);
      }
      if (typeof rg !== "function") return Reflect.apply(target, w, args);
      let renamed: string;
      try {
        renamed = rg(s, frame, w.__zlAnc !== undefined);
      } catch {
        return Reflect.apply(target, w, args);
      }
      return tryEval(target, args, renamed, renamed);
    },
  }), "eval");
  try {
    Object.defineProperty(w, "__zlIEval", { value: wrapped, configurable: true, enumerable: false });
  } catch {
  }
  return wrapped;
}

export function installRuntimeEvalHooks(
  w: Record<string, unknown>,
  frame: boolean,
  rgOf: () => unknown = () => w.__zlRG,
  noEval = false,
): void {
  const natCache = getEvalNat(w);
  try {
    const tt = (w as { trustedTypes?: Record<string, unknown> }).trustedTypes;
    const rawCP = natCache.natCP ?? (tt?.createPolicy as ((...a: unknown[]) => unknown) | undefined);
    if (tt && typeof rawCP === "function") {
      if (!natCache.natCP) natCache.natCP = rawCP;
      const natCP = rawCP.bind(tt);
      const mn = evalBridge(w)?.markNative ?? markNative;
      const wrappedCP = mn(new Proxy(rawCP, {
        apply(_target: unknown, _thisArg: unknown, args: unknown[]) {
          const policy = Reflect.apply(natCP, tt, args) as Record<string, unknown> | undefined;
          if (!policy || typeof policy.createScript !== "function") return policy;
          const natCS = (policy.createScript as (...a: unknown[]) => unknown).bind(policy);
          const wrappedCS = mn(new Proxy(policy.createScript, {
            apply(_t: unknown, _ia: unknown, csArgs: unknown[]) {
              const rg = rgOf() as ((js: string, frame?: boolean, sentinel?: boolean) => string) | undefined;
              const src = csArgs[0];
              if (typeof src !== "string" || typeof rg !== "function" || src.indexOf("__zlP((") !== -1) {
                return Reflect.apply(natCS, policy, csArgs);
              }
              let renamed: string;
              try {
                renamed = rg(src, frame, w.__zlAnc !== undefined);
              } catch {
                return Reflect.apply(natCS, policy, csArgs);
              }
              try {
                const res = Reflect.apply(natCS, policy, [renamed, ...csArgs.slice(1)]);
                if (res && typeof res === "object" && !(rg as { __zlStub?: boolean }).__zlStub) {
                  rewrittenTT.add(res as object);
                  getTTOrig(w).set(res as object, { src, frame, sentinel: w.__zlAnc !== undefined });
                }
                return res;
              } catch (e) {
                if (e instanceof SyntaxError) return Reflect.apply(natCS, policy, csArgs);
                throw e;
              }
            },
          }), "createScript");
          // Trusted Types methods are native brand-checked: bind every function
          // value to the real policy and keep identity stable.
          const boundByProp = new Map<string | symbol, unknown>();
          return new Proxy(policy, {
            get(pt: Record<string, unknown>, prop: string | symbol) {
              if (prop === "createScript") return wrappedCS;
              const cached = boundByProp.get(prop);
              if (cached !== undefined) return cached;
              const v = Reflect.get(pt, prop, pt);
              if (typeof v !== "function") return v;
              const bound = markNative((v as (...a: unknown[]) => unknown).bind(pt), String(prop));
              boundByProp.set(prop, bound);
              return bound;
            },
          });
        },
      }), "createPolicy");
      Object.defineProperty(tt, "createPolicy", { value: wrappedCP, configurable: true });
    }
  } catch {
  }

  try {
    const natF = natCache.natF ?? (w.Function as ((...a: unknown[]) => unknown) | undefined);
    if (typeof natF === "function") {
      if (!natCache.natF) natCache.natF = natF;
      const renameFArgs = (args: unknown[]): unknown[] => {
        const rg = rgOf() as ((js: string, frame?: boolean, sentinel?: boolean) => string) | undefined;
        if (typeof rg !== "function") return args;
        for (let i = 0; i + 1 < args.length; i++) {
          if (typeof args[i] !== "string" || RENAME_TOKENS.test(args[i] as string)) {
            return args;
          }
        }
        const body = args[args.length - 1];
        if (typeof body !== "string") return args;
        let renamed: string;
        try {
          renamed = rg(body, frame, w.__zlAnc !== undefined);
        } catch {
          return args;
        }
        if (renamed === body) return args;
        return args.slice(0, -1).concat(renamed);
      };
      const mn = evalBridge(w)?.markNative ?? markNative;
      const wrapCtor = (ctor: (...a: unknown[]) => unknown, cname: string) => mn(new Proxy(ctor, {
        apply(target: (...a: unknown[]) => unknown, thisArg: unknown, args: unknown[]) {
          if (noEval) throw new EvalError(CSP_EVAL_ERR);
          const ra = renameFArgs(args);
          if (ra === args) return Reflect.apply(target, thisArg, args);
          try {
            return Reflect.apply(target, thisArg, ra);
          } catch (e) {
            if (e instanceof SyntaxError) return Reflect.apply(target, thisArg, args);
            throw e;
          }
        },
        construct(target: (...a: unknown[]) => unknown, args: unknown[], newTarget: unknown) {
          if (noEval) throw new EvalError(CSP_EVAL_ERR);
          const ra = renameFArgs(args);
          const nt = newTarget as (...a: unknown[]) => unknown;
          if (ra === args) return Reflect.construct(target, args, nt);
          try {
            return Reflect.construct(target, ra, nt);
          } catch (e) {
            if (e instanceof SyntaxError) return Reflect.construct(target, args, nt);
            throw e;
          }
        },
      }), cname);
      const wrappedF = wrapCtor(natF, "Function");
      const natDesc = Object.getOwnPropertyDescriptor(w, "Function");
      Object.defineProperty(w, "Function", {
        value: wrappedF,
        writable: true,
        configurable: true,
        enumerable: natDesc?.enumerable ?? false,
      });
      try {
        if (natF.prototype) {
          Object.defineProperty(natF.prototype, "constructor", {
            value: wrappedF,
            writable: true,
            configurable: true,
            enumerable: false,
          });
        }
        if (natCache.subCtors && natCache.subCtors.length > 0) {
          for (const [proto, cname, origC] of natCache.subCtors) {
            Object.defineProperty(proto, "constructor", {
              value: wrapCtor(origC, cname),
              writable: true,
              configurable: true,
              enumerable: false,
            });
          }
        } else {
          const realmProtos = ((): object[] => {
            if (natF === Function) {
              return [
                Object.getPrototypeOf(async function () {}),
                Object.getPrototypeOf(function* () {}),
                Object.getPrototypeOf(async function* () {}),
              ];
            }
            if (noEval) return [];
            const protoExpr =
              "([Object.getPrototypeOf(async function(){}),Object.getPrototypeOf(function*(){}),Object.getPrototypeOf(async function*(){})])";
            const wTT = (w as { trustedTypes?: { createPolicy?: (n: string, r: { createScript: (x: string) => string }) => { createScript: (x: string) => unknown } } }).trustedTypes;
            if (typeof wTT?.createPolicy === "function") {
              const wEval = w.eval as ((code: unknown) => unknown) | undefined;
              if (typeof wEval !== "function") return [];
              try {
                const pol = (w.__zlProtoPol as { createScript: (x: string) => unknown } | undefined)
                  ?? wTT.createPolicy("rt-p", { createScript: (x: string) => x });
                try { Object.defineProperty(w, "__zlProtoPol", { value: pol, configurable: true, enumerable: false }); } catch {}
                const res = wEval(pol.createScript(protoExpr));
                return Array.isArray(res) && res.length === 3 ? (res as object[]) : [];
              } catch {
                return [];
              }
            }
            if (Function.prototype.toString.call(natF).includes("[native code]")) {
              try {
                const res = (natF("return " + protoExpr) as () => unknown)();
                return Array.isArray(res) && res.length === 3 ? (res as object[]) : [];
              } catch {
              }
            }
            return [];
          })();
          const subCtors: Array<[object, string]> = realmProtos.length === 3 ? [
            [realmProtos[0], "AsyncFunction"],
            [realmProtos[1], "GeneratorFunction"],
            [realmProtos[2], "AsyncGeneratorFunction"],
          ] : [];
          const discovered: Array<[object, string, (...a: unknown[]) => unknown]> = [];
          for (const [proto, cname] of subCtors) {
            const c = (proto as { constructor?: (...a: unknown[]) => unknown })?.constructor;
            if (typeof c === "function" && c !== natF) {
              discovered.push([proto, cname, c]);
              Object.defineProperty(proto, "constructor", {
                value: wrapCtor(c, cname),
                writable: true,
                configurable: true,
                enumerable: false,
              });
            }
          }
          if (discovered.length > 0) natCache.subCtors = discovered;
        }
      } catch {
      }
    }
  } catch {
  }
}

export function applyEvalShim(
  w: Record<string, unknown>,
  originMode?: "virtual" | "native",
  evalShim?: "on" | "off",
  evalProxy?: "on" | "off",
  load: (u: string) => Promise<unknown> = (u) => import(u),
  evalShimRenamer?: "on" | "off",
  evalRewrite?: "on" | "off",
  evalSentinel?: "on" | "off",

  ancPath?: string,
  noEval?: "on" | "off",
): void {

  if (originMode !== "virtual") return;

  try {
    const zl = (w as { __ZL?: { perfStack?: string } }).__ZL;
    if (zl && zl.perfStack === "on") applyPerfStackShim(w);
  } catch {
  }
  const pageShim = evalShim === "on";
  const blockEval = noEval === "on";
  const needRenamer = pageShim || evalShimRenamer === "on" || evalRewrite === "on";

  if (!needRenamer && !blockEval) return;
  if (w.__zlEvalShim) return;


  const nat = w.eval;
  if (typeof nat !== "function") return;

  let src = "";
  try {
    const cs = (w.document as { currentScript?: { src?: string } } | undefined)?.currentScript;
    if (cs && typeof cs.src === "string" && cs.src !== "") src = cs.src;
  } catch {
    return;
  }
  if (!src && !blockEval) return;
  try {
    const lo = (w.location as { origin?: string } | undefined)?.origin;
    if (lo && /^https?:\/\//.test(lo)) {
      const u = new NativeURL(src);
      if (u.origin !== lo) src = lo + u.pathname + u.search;
    }
  } catch {
  }

  let frame = false;
  try {
    const p = (w as { parent?: Record<string, unknown> }).parent;
    const t = (w as { top?: unknown }).top;
    frame = p !== undefined ? (p as object) !== (w as object) && "__zl" in p : t !== undefined && w !== t;
  } catch {
  }

  let inherited = false;
  if (evalRewrite === "on") {
    const parentRg = (): ((js: unknown, f?: boolean, s?: boolean) => unknown) | null => {
      try {
        const p = (w as { parent?: Record<string, unknown> }).parent;
        const r = p && (p as object) !== (w as object) ? p.__zlRG : undefined;
        if (typeof r === "function" && !(r as { __zlStub?: boolean }).__zlStub) {
          return r as (js: unknown, f?: boolean, s?: boolean) => unknown;
        }
      } catch {
      }
      return null;
    };
    const prg = parentRg();
    let fn: (a: unknown, f?: boolean, s?: boolean) => unknown;
    if (prg) {
      inherited = true;
      fn = (a: unknown, f?: boolean, s?: boolean): unknown =>
        prg(a, f ?? frame, s ?? (w.__zlAnc !== undefined));
    } else {
      const stub = (a: unknown, f?: boolean, s?: boolean): unknown => {
        const live = parentRg();
        return live ? live(a, f ?? frame, s ?? (w.__zlAnc !== undefined)) : a;
      };
      (stub as { __zlStub?: boolean }).__zlStub = true;
      fn = stub;
    }
    try {
      Object.defineProperty(w, "__zlRG", {
        value: fn,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        w.__zlRG = fn;
      } catch {
      }
    }
  }

  if (!inherited && needRenamer && src) {
    try {
      const doc = w.document as
        | {
            head?: { appendChild?: (n: unknown) => void } | null;
            createElement?: (
              t: string,
            ) => { setAttribute?: (k: string, v: string) => void } | null;
          }
        | undefined;
      const head = doc?.head;
      const mk = doc?.createElement;
      let preloadEl: { remove?: () => void } | null = null;
      if (
        head &&
        typeof head.appendChild === "function" &&
        typeof mk === "function"
      ) {
        const link = mk.call(doc, "link");
        if (link && typeof link.setAttribute === "function") {
          link.setAttribute("rel", "preload");
          link.setAttribute("as", "fetch");
          link.setAttribute("crossorigin", "anonymous");
          link.setAttribute("href", new NativeURL("rewriter_wasm_bg.wasm", src).href);
          head.appendChild(link);
          preloadEl = link as { remove?: () => void };
        }
      }
      try {
        load(new NativeURL("evalrw.js", src).href)
          .catch(() => {})
          .finally(() => { try { preloadEl?.remove?.(); } catch {} });
      } catch {
        try { preloadEl?.remove?.(); } catch {}
        return;
      }
    } catch {
      return;
    }
  }

  const wrapRuntime = pageShim || evalProxy === "on" || evalRewrite === "on" || blockEval;
  if (wrapRuntime) installRuntimeEvalHooks(w, frame, () => w.__zlRG, blockEval);

  if (evalProxy === "on" || evalSentinel === "on") installAncestorStandIn(w, ancPath);
  if (evalSentinel === "on") {
    installSentinelLocation(w);
    installSentinelNative(w);
  }
  const wrapped = installIEval(w, frame, () => w.__zlRG, blockEval);
  if (!wrapped || (evalProxy !== "on" && evalRewrite !== "on" && !blockEval)) return;
  try {
    Object.defineProperty(w, "__zlEvalShim", { value: true, configurable: true });
  } catch {
    return;
  }
  try {
    // Sentinel rewriting routes indirect eval expressions through __zlIEval.
    // Keep native eval for direct calls so they retain the caller's lexical scope.
    if (blockEval || evalRewrite !== "on" || evalSentinel !== "on") w.eval = wrapped;
  } catch {
    try {
      Object.defineProperty(w, "__zlEvalShim", { value: false, configurable: true });
    } catch {

    }
  }
}
