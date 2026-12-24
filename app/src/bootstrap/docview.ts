import { nativeGetter, nativeSetter } from "./native";

type Facade = { href: string; origin: string; hostname: string };
type Hit = { proto: object; d: PropertyDescriptor; get: (this: object) => unknown };

const done = new WeakSet<object>();

function find(start: object | null, key: string): Hit | null {
  let p = start;
  for (let i = 0; i < 6; i++) {
    if (!p) return null;
    let d: PropertyDescriptor | undefined;
    try {
      d = Object.getOwnPropertyDescriptor(p, key);
    } catch {
      return null;
    }
    if (d && typeof d.get === "function") {
      return { proto: p, d, get: d.get as unknown as (this: object) => unknown };
    }
    try {
      p = Object.getPrototypeOf(p) as object | null;
    } catch {
      return null;
    }
  }
  return null;
}

export function applyDocView(w: Record<string, unknown>): void {
  const ZL = w.__ZL as { locationOrigin?: string } | undefined;
  if (!ZL || ZL.locationOrigin !== "virtual") return;
  const zl = w.__zl as Facade | undefined;
  if (!zl || typeof zl.href !== "string" || typeof zl.origin !== "string") return;
  const doc = w.document as object | undefined;
  if (!doc || done.has(doc)) return;
  done.add(doc);

  const patch = (key: string, value: () => string): void => {
    const hit = find(Object.getPrototypeOf(doc) as object | null, key);
    if (!hit || hit.d.configurable !== true) return;
    const natGet = hit.get;
    try {
      const impl = function (this: object): string {
        if (this === doc) {
          if (key === "referrer") {
            try {
              const nat = String(natGet.call(this));
              if (nat === "") return "";
            } catch {
            }
          }
          return value();
        }
        try {
          return String(natGet.call(this));
        } catch {
          return value();
        }
      };
      Object.defineProperty(hit.proto, key, {
        configurable: true,
        enumerable: hit.d.enumerable,
        get: nativeGetter(key, impl) ?? impl,
      });
    } catch {
    }
  };

  patch("URL", () => zl.href);
  patch("documentURI", () => zl.href);
  patch("referrer", () => {
    try {
      if (w.parent && w.parent !== w) {
        const pvo = (w.parent as unknown as { __zlVO?: unknown }).__zlVO;
        if (typeof pvo === "string" && pvo) return pvo + "/";
      }
    } catch {
    }
    return zl.origin + "/";
  });
  /* baseURI stays with vloc: it resolves base href and the served base. */

  const hit = find(Object.getPrototypeOf(doc) as object | null, "domain");
  if (hit && hit.d.configurable === true) {
    const natGet = hit.get;
    const natSet = hit.d.set as ((this: object, v: string) => void) | undefined;
    try {
      let overriddenDomain: string | null = null;
      const domGet = function (this: object): string {
        if (this === doc) return overriddenDomain ?? zl.hostname;
        try {
          return String(natGet.call(this));
        } catch {
          return "";
        }
      };
      const domSet = function (this: object, v: string): void {
        const s = String(v).trim().toLowerCase();
        if (this === doc) {
          const cur = (overriddenDomain ?? zl.hostname).toLowerCase();
          if (s && (s === cur || cur.endsWith("." + s))) {
            overriddenDomain = s;
            return;
          }
        }
        try {
          natSet?.call(this, s);
        } catch {
        }
      };
      Object.defineProperty(hit.proto, "domain", {
        configurable: true,
        enumerable: hit.d.enumerable,
        get: nativeGetter("domain", domGet) ?? domGet,
        set: nativeSetter("domain", domSet) ?? domSet,
      });
    } catch {
    }
  }
}
