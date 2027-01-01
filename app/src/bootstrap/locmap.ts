import { markNative } from "./native";

const KEY = Symbol.for("__zlLocation");
const KEY_TOP = Symbol.for("__zlTop");
const KEY_PAR = Symbol.for("__zlParent");
const KEY_EVAL = Symbol.for("__zlEval");
const HIDDEN_SYMS = new Set<unknown>([KEY, KEY_TOP, KEY_PAR, KEY_EVAL, Symbol.for("__zlNativeNames"), Symbol.for("__zlTTOrig")]);

export function applyLocMap(w: Record<string, unknown>): void {
  const O = w.Object as unknown as (ObjectConstructor & Record<string, unknown>) | undefined;
  const OP = O?.prototype as unknown;
  const doc = w.document;
  if (!O || !OP) return;

  const zl = (): { href: string } | undefined =>
    w.__zl as { href: string } | undefined;

  const has = (sym: symbol): boolean => Object.prototype.hasOwnProperty.call(OP, sym);
  try {
    if (!has(KEY)) O.defineProperty(OP, KEY, {
      get(this: unknown): unknown {
        if (this === w || this === doc) {
          return zl() ?? (this as { location?: unknown }).location;
        }
        if (this && typeof this === "object") {
          try {
            const ozl = (this as { __zl?: unknown }).__zl;
            if (ozl && typeof ozl === "object") return ozl;
            const dv = (this as { defaultView?: { __zl?: unknown } }).defaultView;
            if (dv && typeof dv.__zl === "object" && dv.__zl) return dv.__zl;
          } catch {}
        }
        return (this as { location?: unknown }).location;
      },
      set(this: unknown, v: unknown): void {
        const z = zl();
        if ((this === w || this === doc) && z !== undefined) {
          z.href = v as string;
          return;
        }
        if (this && typeof this === "object") {
          try {
            const ozl = (this as { __zl?: { href: string } }).__zl;
            if (ozl && typeof ozl === "object") { ozl.href = v as string; return; }
            const dv = (this as { defaultView?: { __zl?: { href: string } } }).defaultView;
            if (dv && typeof dv.__zl === "object" && dv.__zl) { dv.__zl.href = v as string; return; }
          } catch {}
        }
        (this as { location?: unknown }).location = v;
      },
      configurable: false,
      enumerable: false,
    });
  } catch {
  }

  const xoCache = new WeakMap<object, unknown>();
  const secErr = (): Error => {
    const vo = typeof w.__zlVO === "string" ? w.__zlVO : "";
    const msg = `Blocked a frame with origin "${vo}" from accessing a cross-origin frame.`;
    const DE = (w.DOMException ?? globalThis.DOMException) as (new (m?: string, n?: string) => Error) | undefined;
    if (typeof DE === "function") return new DE(msg, "SecurityError");
    const e = new Error(msg);
    e.name = "SecurityError";
    return e;
  };
  const XO_WIN_KEYS = ["blur", "close", "closed", "focus", "frames", "length", "location", "opener", "parent", "postMessage", "self", "top", "window"];
  const XO_LOC_KEYS = ["href", "replace"];
  const isCrossOrigin = (target: Record<string, unknown>): boolean => {
    try {
      const a = w.__zlVO;
      const b = target.__zlVO;
      if (a === "null" || b === "null") return true;
      return typeof a === "string" && a.length > 0 && typeof b === "string" && b.length > 0 && a !== b;
    } catch {
      return false;
    }
  };
  const xoLocation = (target: Record<string, unknown>): unknown =>
    new Proxy({}, {
      get(_t, prop) {
        if (prop === "replace") {
          return (u: string) => {
            const loc = (target.__zl ?? target.location) as { replace?: (s: string) => void } | undefined;
            loc?.replace?.(u);
          };
        }
        if (prop === "then" || prop === Symbol.toStringTag || prop === Symbol.hasInstance || prop === Symbol.isConcatSpreadable) return undefined;
        throw secErr();
      },
      set(_t, prop, v) {
        if (prop === "href") {
          const loc = (target.__zl ?? target.location) as { href?: unknown } | undefined;
          if (loc) loc.href = v;
          return true;
        }
        throw secErr();
      },
      ownKeys: () => XO_LOC_KEYS,
      getOwnPropertyDescriptor(_t, prop) {
        if (prop === "href") return { configurable: true, enumerable: false, get: () => { throw secErr(); }, set: () => {} };
        if (prop === "replace") return { configurable: true, enumerable: false, writable: false, value: () => {} };
        throw secErr();
      },
    });
  const wrapCrossOrigin = (target: Record<string, unknown>): unknown => {
    if (!isCrossOrigin(target)) return target;
    const cached = xoCache.get(target);
    if (cached) return cached;
    let locPx: unknown;
    const px: unknown = new Proxy({}, {
      get(_t, prop) {
        if (prop === "postMessage") return target.postMessage;
        if (prop === "closed" || prop === "length") return target[prop];
        if (prop === "self" || prop === "window" || prop === "frames") return px;
        if (prop === "parent" || prop === KEY_PAR) return wrapAncParent(target);
        if (prop === "top" || prop === KEY_TOP) return wrapTop();
        if (prop === "opener") {
          const op = target.opener as Record<string, unknown> | null | undefined;
          return op && typeof op === "object" ? wrapCrossOrigin(op) : null;
        }
        if (prop === "location" || prop === KEY) return (locPx ??= xoLocation(target));
        if (prop === "blur" || prop === "close" || prop === "focus") {
          const fn = target[prop];
          return typeof fn === "function" ? (...a: unknown[]) => Reflect.apply(fn, target, a) : undefined;
        }
        if (prop === "then" || prop === Symbol.toStringTag || prop === Symbol.hasInstance || prop === Symbol.isConcatSpreadable) return undefined;
        throw secErr();
      },
      set() {
        throw secErr();
      },
      ownKeys: () => XO_WIN_KEYS,
      getOwnPropertyDescriptor(_t, prop) {
        if (typeof prop === "string" && XO_WIN_KEYS.includes(prop)) {
          return { configurable: true, enumerable: false, writable: false, value: undefined };
        }
        throw secErr();
      },
    });
    xoCache.set(target, px);
    return px;
  };
  const wrapAncParent = (cur: Record<string, unknown>): unknown => {
    try {
      const p = cur.parent as Record<string, unknown> | undefined;
      if (p && (p as object) !== (cur as object) && "__zl" in p) return wrapCrossOrigin(p);
    } catch {
    }
    return wrapCrossOrigin(cur);
  };
  const wrapParent = (): unknown => {
    try {
      const p = w.parent as Record<string, unknown> | undefined;
      if (p && (p as object) !== (w as object) && "__zl" in p) {
        if (isCrossOrigin(p)) return wrapCrossOrigin(p);
        if (w.__zlAnc !== undefined) return w.__zlAnc;
        return p;
      }
    } catch {
    }
    return w;
  };
  const wrapTop = (): unknown => {
    let cur = w;
    for (;;) {
      try {
        const p = cur.parent as Record<string, unknown> | undefined;
        if (!p || (p as object) === (cur as object) || !("__zl" in p)) break;
        cur = p;
      } catch {
        break;
      }
    }
    if (cur === w) return w;
    if (isCrossOrigin(cur)) return wrapCrossOrigin(cur);
    if (cur === w.parent && w.__zlAnc !== undefined) return w.__zlAnc;
    return cur;
  };

  const symProps: Array<[symbol, string, () => unknown]> = [
    [KEY_TOP, "top", wrapTop],
    [KEY_PAR, "parent", wrapParent],
    [KEY_EVAL, "eval", () => w.__zlIEval ?? w.eval],
  ];
  try {
    for (const [sym, prop, getWin] of symProps) {
      if (!has(sym)) {
        O.defineProperty(OP, sym, {
          get(this: unknown): unknown {
            return this === w ? getWin() : (this as Record<string, unknown>)[prop];
          },
          set(this: unknown, v: unknown): void {
            (this as Record<string, unknown>)[prop] = v;
          },
          configurable: false,
          enumerable: false,
        });
      }
    }
    const isZlTarget = (o: unknown): boolean => {
      if (o === w || o === doc) return true;
      if (!o || typeof o !== "object") return false;
      try {
        if ("__zl" in o) return true;
        const dv = (o as { defaultView?: unknown }).defaultView;
        return !!dv && typeof dv === "object" && "__zl" in dv;
      } catch {
        return false;
      }
    };
    O.defineProperty(w, "__zlP", {
      value: function (k: unknown, o?: unknown): unknown {
        if (arguments.length > 1 && !isZlTarget(o)) return k;
        return k === "location" ? KEY : k === "top" ? KEY_TOP : k === "parent" ? KEY_PAR : k === "eval" ? KEY_EVAL : k;
      },
      configurable: true,
      enumerable: false,
    });
  } catch {
  }

  const isZlMark = (v: unknown): boolean => {
    if (typeof v === "string") return !v.startsWith("__zl") && !v.startsWith("__ZL");
    if (typeof v === "symbol") {
      const d = v.description;
      return typeof d !== "string" || (!d.startsWith("__zl") && !d.startsWith("__ZL"));
    }
    return true;
  };
  const hide = (v: unknown): boolean => !HIDDEN_SYMS.has(v) && isZlMark(v);
  const natHop = (OP as Record<string, unknown>).hasOwnProperty as ((this: unknown, k: PropertyKey) => boolean) | undefined;
  const filtered = (t: unknown): boolean => {
    if (t === OP || t === w || (w.__zlAnc && t === w.__zlAnc)) return true;
    if (!t || typeof t !== "object" || typeof natHop !== "function") return false;
    try {
      const r = t as Record<string, unknown>;
      return natHop.call(t, KEY) || (r.self === t && r.window === t && (natHop.call(t, "__zl") || natHop.call(t, "__ZL") || natHop.call(t, "__zlP")));
    } catch {
      return false;
    }
  };
  const wrapList = (holder: Record<string, unknown> | undefined, name: string): void => {
    try {
      const native = holder?.[name] as ((t: unknown) => unknown) | undefined;
      if (typeof native !== "function") return;
      const p = markNative(new Proxy(native, {
        apply(t, _th, args) {
          const out = Reflect.apply(t, undefined, args);
          return filtered(args[0]) && Array.isArray(out) ? out.filter(hide) : out;
        },
      }), name);
      O.defineProperty(holder!, name, { value: p, writable: true, configurable: true });
    } catch {
    }
  };
  wrapList(O as unknown as Record<string, unknown>, "keys");
  wrapList(O as unknown as Record<string, unknown>, "getOwnPropertyNames");
  wrapList(O as unknown as Record<string, unknown>, "getOwnPropertySymbols");
  wrapList(w.Reflect as unknown as Record<string, unknown> | undefined, "ownKeys");
  try {
    const refObj = w.Reflect as Record<string, unknown> | undefined;
    const natGet = refObj?.get as ((t: object, k: PropertyKey, r?: unknown) => unknown) | undefined;
    if (refObj && typeof natGet === "function") {
      const p = markNative(new Proxy(natGet, {
        apply(t, _th, args) {
          const tgt = args[0];
          const k = args[1];
          if (tgt === w) {
            if (k === "location") return zl() ?? Reflect.apply(t, undefined, args);
            if (k === "top") return wrapTop();
            if (k === "parent") return wrapParent();
            if (k === "eval") return w.__zlIEval ?? w.eval;
          } else if (tgt === doc && k === "location") {
            return zl() ?? Reflect.apply(t, undefined, args);
          }
          return Reflect.apply(t, undefined, args);
        },
      }), "get");
      O.defineProperty(refObj, "get", { value: p, writable: true, configurable: true });
    }
  } catch {
  }
  try {
    const gopd = (O as Record<string, unknown>).getOwnPropertyDescriptors as
      | ((t: unknown) => Record<string | symbol, unknown>)
      | undefined;
    if (typeof gopd === "function") {
      const p = markNative(new Proxy(gopd, {
        apply(t, _th, args) {
          const out = Reflect.apply(t, undefined, args);
          if (out && typeof out === "object" && filtered(args[0])) {
            for (const s of HIDDEN_SYMS) delete out[s as symbol];
            for (const s of Object.getOwnPropertySymbols(out)) if (!hide(s)) delete out[s];
            for (const k of Object.keys(out)) if (!isZlMark(k)) delete out[k];
          }
          return out;
        },
      }), "getOwnPropertyDescriptors");
      O.defineProperty(O, "getOwnPropertyDescriptors", { value: p, writable: true, configurable: true });
    }
  } catch {
  }
  const wrapDesc = (holder: Record<string, unknown> | undefined, name: string): void => {
    try {
      const nat = holder?.[name] as ((t: unknown, k: PropertyKey) => unknown) | undefined;
      if (typeof nat !== "function") return;
      const p = markNative(new Proxy(nat, {
        apply(t, _th, args) {
          if (args[0] !== OP && filtered(args[0]) && !hide(args[1])) return undefined;
          return Reflect.apply(t, undefined, args);
        },
      }), name);
      O.defineProperty(holder!, name, { value: p, writable: true, configurable: true });
    } catch {}
  };
  wrapDesc(O as unknown as Record<string, unknown>, "getOwnPropertyDescriptor");
  wrapDesc(w.Reflect as unknown as Record<string, unknown> | undefined, "getOwnPropertyDescriptor");
  try {
    const natHasOwn = (O as Record<string, unknown>).hasOwn as ((t: unknown, k: PropertyKey) => boolean) | undefined;
    if (typeof natHasOwn === "function") {
      const p = markNative(new Proxy(natHasOwn, {
        apply(t, _th, args) {
          if (args[0] !== OP && filtered(args[0]) && !hide(args[1])) return false;
          return Reflect.apply(t, undefined, args);
        },
      }), "hasOwn");
      O.defineProperty(O, "hasOwn", { value: p, writable: true, configurable: true });
    }
  } catch {}
  try {
    if (typeof natHop === "function") {
      const p = markNative(new Proxy(natHop, {
        apply(t, th, args) {
          if (th !== OP && filtered(th) && !hide(args[0])) return false;
          return Reflect.apply(t, th, args);
        },
      }), "hasOwnProperty");
      O.defineProperty(OP, "hasOwnProperty", { value: p, writable: true, configurable: true });
    }
  } catch {}
  try {
    const refObj = w.Reflect as Record<string, unknown> | undefined;
    const natHas = refObj?.has as ((t: object, k: PropertyKey) => boolean) | undefined;
    if (refObj && typeof natHas === "function") {
      const p = markNative(new Proxy(natHas, {
        apply(t, _th, args) {
          if (args[0] !== OP && filtered(args[0]) && !hide(args[1])) return false;
          return Reflect.apply(t, undefined, args);
        },
      }), "has");
      O.defineProperty(refObj, "has", { value: p, writable: true, configurable: true });
    }
  } catch {}
}
