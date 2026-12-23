import { markNative } from "./native";

const KEY = Symbol.for("__zlLocation");
const KEY_TOP = Symbol.for("__zlTop");
const KEY_PAR = Symbol.for("__zlParent");
const KEY_EVAL = Symbol.for("__zlEval");
const HIDDEN_SYMS = new Set<unknown>([KEY, KEY_TOP, KEY_PAR, KEY_EVAL]);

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
        return (this as { location?: unknown }).location;
      },
      set(this: unknown, v: unknown): void {
        const z = zl();
        if ((this === w || this === doc) && z !== undefined) {
          z.href = v as string;
          return;
        }
        (this as { location?: unknown }).location = v;
      },
      configurable: false,
      enumerable: false,
    });
  } catch {
  }

  const wrapParent = (): unknown => {
    try {
      const p = w.parent as Record<string, unknown> | undefined;
      if (p && (p as object) !== (w as object) && "__zl" in p) return p;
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
    O.defineProperty(w, "__zlP", {
      value: function (k: unknown, o?: unknown): unknown {
        if (arguments.length > 1 && o !== w && o !== doc) return k;
        return k === "location" ? KEY : k === "top" ? KEY_TOP : k === "parent" ? KEY_PAR : k === "eval" ? KEY_EVAL : k;
      },
      configurable: true,
      enumerable: false,
    });
  } catch {
  }

  const isZlMark = (v: unknown): boolean =>
    typeof v !== "string" || (!v.startsWith("__zl") && !v.startsWith("__ZL"));
  const hide = (v: unknown): boolean => !HIDDEN_SYMS.has(v) && isZlMark(v);
  const filtered = (t: unknown): boolean => t === OP || t === w;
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
  wrapList(O as unknown as Record<string, unknown>, "getOwnPropertyNames");
  wrapList(O as unknown as Record<string, unknown>, "getOwnPropertySymbols");
  wrapList(w.Reflect as unknown as Record<string, unknown> | undefined, "ownKeys");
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
            if (args[0] === w) {
              for (const k of Object.keys(out)) if (!isZlMark(k)) delete out[k];
            }
          }
          return out;
        },
      }), "getOwnPropertyDescriptors");
      O.defineProperty(O, "getOwnPropertyDescriptors", { value: p, writable: true, configurable: true });
    }
  } catch {
  }
}
