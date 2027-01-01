type Fn = (...a: any[]) => any;

export const EVAL_BRIDGE = Symbol.for("__zlEvalBridge");

interface EvalBridge {
  lookupMinted: (route: string) => string | null;
  anchorVirtual: (v: string) => string | undefined;
  NativeURL: typeof URL;
  markNative: typeof markNative;
  nativeGetter: typeof nativeGetter;
}

export const EVAL_SUB = Symbol.for("__zlEvalSub");

interface EvalSub {
  installIEval: (w: Record<string, unknown>, frame: boolean, rgOf?: () => unknown, noEval?: boolean) => unknown;
  installRuntimeEvalHooks: (w: Record<string, unknown>, frame: boolean, rgOf?: () => unknown, noEval?: boolean) => void;
  applyPerfStackShim: (w: Record<string, unknown>) => void;
}

export function evalBridge(w: unknown): EvalBridge | undefined {
  return (w as Record<symbol, EvalBridge | undefined> | null | undefined)?.[EVAL_BRIDGE];
}

export function evalSub(w: unknown): EvalSub | undefined {
  return (w as Record<symbol, EvalSub | undefined> | null | undefined)?.[EVAL_SUB];
}

const NATIVE_NAMES_SYM = Symbol.for("__zlNativeNames");
function sharedWeakMap<V>(sym: symbol): WeakMap<object, V> {
  try {
    let cur: Record<PropertyKey, unknown> = globalThis as unknown as Record<PropertyKey, unknown>;
    for (let i = 0; i < 8; i++) {
      const par = cur.parent as Record<PropertyKey, unknown> | undefined;
      if (!par || par === cur) break;
      try {
        if (sym in par || "__zl" in par || "__ZL" in par) {
          cur = par;
          continue;
        }
      } catch {
        break;
      }
      break;
    }
    const existing = cur[sym];
    if (existing && typeof (existing as WeakMap<object, V>).get === "function" && typeof (existing as WeakMap<object, V>).set === "function") {
      return existing as WeakMap<object, V>;
    }
    const wm = new WeakMap<object, V>();
    Object.defineProperty(cur, sym, { value: wm, configurable: true, enumerable: false });
    return wm;
  } catch {
    return new WeakMap<object, V>();
  }
}
const nativeNames = sharedWeakMap<string>(NATIVE_NAMES_SYM);
const patchedFnProto = new WeakSet<object>();

export function markNative<T extends object>(fn: T, name: string): T {
  try {
    nativeNames.set(fn, name);
  } catch {
  }
  return fn;
}

export function isNativeMarked(fn: unknown): boolean {
  return (typeof fn === "function" || (typeof fn === "object" && fn !== null)) && nativeNames.has(fn);
}

function stripCall(s: string, prefix: string, open: number): string {
  for (let i = s.indexOf(prefix); i >= 0; i = s.indexOf(prefix)) {
    let d = open, j = i + prefix.length, q = "", esc = false, innerEnd = -1;
    while (j < s.length && d > 0) {
      const ch = s[j++];
      if (q) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === q) q = "";
      } else if (ch === "'" || ch === '"' || ch === "`") q = ch;
      else if (ch === "(") d++;
      else if (ch === ")") {
        d--;
        if (open === 2 && d === 1 && innerEnd < 0) innerEnd = j - 1;
      }
    }
    if (d) break;
    const end = innerEnd >= 0 ? innerEnd : j - open;
    s = s.slice(0, i) + s.slice(i + prefix.length, end) + s.slice(j);
  }
  return s;
}

export function unrewriteSource(s: string): string {
  if (s.indexOf("__zl") < 0) return s;
  const base = stripCall(
    stripCall(s, "__zlP((", 2).replace(
      /\[Symbol\.for\("__zl(Location|Top|Parent|Eval)"\)\]/g,
      (_, k: string) => "." + k.toLowerCase(),
    ),
    "__zlRG(",
    1,
  );
  return stripCall(stripCall(base, "__zlAncPm(", 1), "__zlAncLoc(", 1)
    .replace(/__zlAncStr\("topOrigin"\)/g, "top.location.origin")
    .replace(/__zlAncStr\("topTitle"\)/g, "top.document.title");
}

export function installToString(w: Record<string, any>): void {
  try {
    const fp = w.Function?.prototype;
    if (!fp || patchedFnProto.has(fp) || typeof fp.toString !== "function") return;
    const wrapped = markNative(
      new Proxy(fp.toString, {
        apply(t, th, a) {
          const n = th && (typeof th === "function" || typeof th === "object") ? nativeNames.get(th) : undefined;
          if (n !== undefined) return "function " + n + "() { [native code] }";
          const out = Reflect.apply(t, th, a);
          return typeof out === "string" ? unrewriteSource(out) : out;
        },
      }),
      "toString",
    );
    Object.defineProperty(fp, "toString", { value: wrapped, writable: true, configurable: true, enumerable: false });
    patchedFnProto.add(fp);
  } catch {
  }
}

export function nativeMethod<T extends Fn>(fn: T, name: string, len: number, receiver: object): T {
  try {
    const bound = Function.prototype.bind.call(fn, receiver) as T;
    Object.defineProperties(bound, { name: { value: name }, length: { value: len } });
    return markNative(bound, name);
  } catch {
    return fn;
  }
}

export function nativeFn<T extends Fn>(fn: T, name: string, len: number): T {
  try {
    const holder: Record<string, any> = { [name](this: any, ...a: any[]) { return fn.apply(this, a); } };
    const m = holder[name] as T;
    Object.defineProperties(m, { name: { value: name }, length: { value: len } });
    return markNative(m, name) as T;
  } catch {
    return fn;
  }
}

export function nativeValue<T>(v: T, name: string, len: number): T {
  try {
    const f = v as unknown as Fn;
    Object.defineProperties(f, { name: { value: name }, length: { value: len } });
    return markNative(v as unknown as object, name) as unknown as T;
  } catch {
    return v;
  }
}

export function nativeGetter(name: string, impl: (this: any) => unknown, full?: string): (() => unknown) | null {
  try {
    const holder: Record<string, any> = { get [name]() { return impl.call(this); } };
    const d = Object.getOwnPropertyDescriptor(holder, name);
    const g = d ? d.get : undefined;
    if (typeof g !== "function") return null;
    const label = full || "get " + name;
    Object.defineProperty(g, "name", { value: label });
    return markNative(g, label) as () => unknown;
  } catch {
    return null;
  }
}

export function nativeSetter(name: string, impl: (this: any, v: any) => void, full?: string): ((v: any) => void) | null {
  try {
    const holder: Record<string, any> = { set [name](v: any) { impl.call(this, v); } };
    const d = Object.getOwnPropertyDescriptor(holder, name);
    const s = d ? d.set : undefined;
    if (typeof s !== "function") return null;
    const label = full || "set " + name;
    Object.defineProperty(s, "name", { value: label });
    return markNative(s, label) as (v: any) => void;
  } catch {
    return null;
  }
}
