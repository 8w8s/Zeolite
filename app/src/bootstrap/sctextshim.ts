import { markNative } from "./native";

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
  evalRewrite?: "on" | "off",
): void {

  if (originMode !== "virtual" || (evalShim !== "on" && evalRewrite !== "on")) return;
  if (w.__zlSCTShim) return;
  const SE = w.HTMLScriptElement as (new () => object) | undefined;
  const NP = w.Node as { prototype?: object } | undefined;
  const sep = SE?.prototype;
  const npp = NP?.prototype;
  if (!sep || !npp) return;

  let frame = false;
  try {
    const p = (w as { parent?: Record<string, unknown> }).parent;
    const t = w.top;
    frame = p !== undefined ? (p as object) !== (w as object) && "__zl" in p : t !== undefined && w !== t;
  } catch {
  }
  const originals = new WeakMap<object, string>();
  const trap = (target: object, key: string): boolean => {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc || typeof desc.get !== "function" || typeof desc.set !== "function") {
      return false;
    }
    const natGet = desc.get as Callable;
    const natSet = desc.set as Callable;
    const setP = markNative(new Proxy(natSet, {
      apply(_t, thisArg, args) {
        try {
          const el = thisArg as { nodeName?: string };
          const value = args[0];
          if (
            el &&
            (el.nodeName === "SCRIPT" || el instanceof SE) &&
            typeof value === "string" &&
            value !== "" &&
            typeof w.__zlRG === "function" &&
            isScriptType(Reflect.get(el, "type"))
          ) {
            let renamed: unknown;
            try {
              renamed = (w.__zlRG as Callable)(value, frame, w.__zlAnc !== undefined);
            } catch {
              return Reflect.apply(natSet, thisArg, args);
            }
            if (typeof renamed === "string" && renamed !== value) {
              originals.set(el, value);
              try {
                return Reflect.apply(natSet, thisArg, [renamed]);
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
    }), "set " + key);
    const getP = markNative(new Proxy(natGet, {
      apply(_t, thisArg, _args) {
        try {
          if (originals.has(thisArg as object)) {
            return originals.get(thisArg as object);
          }
        } catch {
        }
        return Reflect.apply(natGet, thisArg, []);
      },
    }), "get " + key);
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
  const htmlProto = (w.HTMLElement as { prototype?: object } | undefined)?.prototype;
  const ownIT = trap(sep, "innerText") || (htmlProto ? trap(htmlProto, "innerText") : false);
  const nodeTC = ownTC ? false : trap(npp, "textContent");
  const installed = ownTC || alias || ownIT || nodeTC;
  try {
    Object.defineProperty(w, "__zlSCTShim", { value: installed, configurable: true });
  } catch {
  }
}
