type AnyRecord = Record<string, unknown>;
type Callable = (...a: unknown[]) => unknown;

const JS_ESSENCES = new Set([
  "",
  "module",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/x-javascript",
  "text/javascript1.5",
]);

function isScriptType(t: unknown): boolean {
  if (t == null) return true;
  if (typeof t !== "string") return false;
  return JS_ESSENCES.has(t.trim().toLowerCase());
}

export function applySCTextShim(
  w: AnyRecord,
  originMode?: "virtual" | "native",
  evalShim?: "on" | "off",
  scriptText?: "on" | "off",
): void {

  if (originMode !== "virtual" || (evalShim !== "on" && scriptText !== "on")) return;
  if (w.__zlSCTShim) return;
  const SE = w.HTMLScriptElement as (new () => object) | undefined;
  const NP = w.Node as { prototype?: object } | undefined;
  const sep = SE?.prototype;
  const npp = NP?.prototype;
  if (!sep || !npp) return;

  let frame = false;
  try {
    const t = w.top;
    frame = t !== undefined && w !== t;
  } catch {
  }
  const originals = new WeakMap<object, string>();
  // Trusted Types pages hand the setters a TrustedScript, not a string. Grab
  // the native hooks now, before the page can wrap or lock them.
  const tt = w.trustedTypes as
    | { isScript?: (v: unknown) => boolean; createPolicy?: Callable }
    | undefined;
  const isTS = tt && typeof tt.isScript === "function" ? tt.isScript.bind(tt) : null;
  const mkPolicy = tt && typeof tt.createPolicy === "function" ? tt.createPolicy.bind(tt) : null;
  let minter: ((s: string) => unknown) | null | undefined;
  const mint = (s: string): unknown => {
    if (minter === undefined) {
      try {
        const p = mkPolicy?.("__zl_sct", { createScript: (x: unknown) => x }) as
          | { createScript?: (x: string) => unknown }
          | undefined;
        minter = p?.createScript ? p.createScript.bind(p) : null;
      } catch {
        minter = null;
      }
    }
    return minter ? minter(s) : undefined;
  };
  const trap = (target: object, key: string): boolean => {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc || typeof desc.get !== "function" || typeof desc.set !== "function") {
      return false;
    }
    const natGet = desc.get as Callable;
    const natSet = desc.set as Callable;
    const setP = new Proxy(natSet, {
      apply(_t, thisArg, args) {
        try {
          const el = thisArg as object;
          const raw = args[0];
          let trusted = false;
          try {
            trusted = typeof raw !== "string" && !!isTS && isTS!(raw);
          } catch {
          }
          const value = trusted ? String(raw) : raw;
          const rg = w.__zlRG;
          if (
            el instanceof SE &&
            typeof value === "string" &&
            value !== "" &&
            typeof rg === "function" &&
            isScriptType(Reflect.get(el, "type"))
          ) {
            let renamed: unknown;
            try {
              renamed = (rg as Callable)(value, frame);
            } catch {
              return Reflect.apply(natSet, thisArg, args);
            }
            if (typeof renamed === "string" && renamed !== value) {
              const out = trusted ? mint(renamed) : renamed;
              if (out === undefined) return Reflect.apply(natSet, thisArg, args);
              originals.set(el, value);
              try {
                return Reflect.apply(natSet, thisArg, [out]);
              } catch (e) {
                originals.delete(el);
                throw e;
              }
            }
          }
        } catch {

        }
        return Reflect.apply(natSet, thisArg, args);
      },
    });
    const getP = new Proxy(natGet, {
      apply(_t, thisArg, _args) {
        try {
          if (originals.has(thisArg as object)) {
            return originals.get(thisArg as object);
          }
        } catch {
        }
        return Reflect.apply(natGet, thisArg, []);
      },
    });
    try {
      Object.defineProperty(target, key, {
        get: getP,
        set: setP,
        configurable: true,
        enumerable: desc.enumerable,
      });
    } catch {
      return false;
    }
    return true;
  };

  const ownTC = trap(sep, "textContent");
  const alias = trap(sep, "text");
  const nodeTC = ownTC ? false : trap(npp, "textContent");
  const hep = (w.HTMLElement as { prototype?: object } | undefined)?.prototype;
  // Chromium also defines innerText on HTMLScriptElement itself (Trusted Types
  // spec), which shadows the HTMLElement one, so trap both.
  const innerS = trap(sep, "innerText");
  const inner = (hep ? trap(hep, "innerText") : false) || innerS;
  const installed = ownTC || alias || nodeTC || inner;
  try {
    Object.defineProperty(w, "__zlSCTShim", { value: installed, configurable: true });
  } catch {
  }
}
