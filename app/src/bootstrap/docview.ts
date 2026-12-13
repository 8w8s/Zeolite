import { lookLike } from "./nativemask";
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
  const natOrigin = String((w.location as { origin?: string } | undefined)?.origin ?? "");
  if (natOrigin === "") return;
  done.add(doc);

  const strip = (u: string): string =>
    u.indexOf(natOrigin) === 0 ? u.slice(natOrigin.length) : "";

  const patch = (key: string, value: (native: string) => string, nodes = false): void => {
    const hit = find(Object.getPrototypeOf(doc) as object | null, key);
    if (!hit || hit.d.configurable !== true) return;
    const natGet = hit.get;
    try {
      const nd: PropertyDescriptor = {
        configurable: true,
        enumerable: hit.d.enumerable,
        get(this: object): string {
          let nv: string;
          try {
            nv = String(natGet.call(this));
          } catch {
            return zl.href;
          }
          const own = this === doc || (nodes && (this as Node).ownerDocument === doc);
          return own ? value(nv) : nv;
        },
      };
      lookLike(nd.get as () => string, natGet);
      Object.defineProperty(hit.proto, key, nd);
    } catch {
    }
  };

  patch("URL", () => zl.href);
  patch("documentURI", () => zl.href);
  patch("baseURI", (nv) => zl.origin + (strip(nv) || "/"), true);
  patch("referrer", () => zl.origin + "/");

  const hit = find(Object.getPrototypeOf(doc) as object | null, "domain");
  if (hit && hit.d.configurable === true) {
    const natGet = hit.get;
    const natSet = hit.d.set as ((this: object, v: string) => void) | undefined;
    try {
      const dd: PropertyDescriptor = {
        configurable: true,
        enumerable: hit.d.enumerable,
        get(this: object): string {
          if (this === doc) return zl.hostname;
          try {
            return String(natGet.call(this));
          } catch {
            return "";
          }
        },
        set(this: object, v: string): void {
          const s = String(v);
          if (this === doc && (s === zl.hostname || zl.hostname.endsWith("." + s))) return;
          try {
            natSet?.call(this, s);
          } catch {
          }
        },
      };
      lookLike(dd.get as () => string, natGet);
      if (natSet) lookLike(dd.set as (v: string) => void, natSet);
      Object.defineProperty(hit.proto, "domain", dd);
    } catch {
    }
  }

  /* The shell frames the page from the same origin, so frameElement hands
     back its iframe. A foreign-origin embed reads null; match that. isolation
     reads the real one earlier in boot. */
  try {
    const fd = Object.getOwnPropertyDescriptor(w, "frameElement");
    if (fd && fd.configurable && typeof fd.get === "function") {
      const fe: PropertyDescriptor = {
        configurable: true,
        enumerable: fd.enumerable,
        get(): null {
          return null;
        },
      };
      lookLike(fe.get as () => null, fd.get);
      Object.defineProperty(w, "frameElement", fe);
    }
  } catch {
  }
}
