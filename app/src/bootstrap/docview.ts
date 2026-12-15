type Facade = { hostname: string };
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
  if (!zl || typeof zl.hostname !== "string") return;
  const doc = w.document as object | undefined;
  if (!doc || done.has(doc)) return;
  done.add(doc);

  /* URL, documentURI, baseURI and referrer belong to vloc: it resolves
     base href and the served base. Re-patching here broke baseURI. */
const hit = find(Object.getPrototypeOf(doc) as object | null, "domain");
  if (hit && hit.d.configurable === true) {
    const natGet = hit.get;
    const natSet = hit.d.set as ((this: object, v: string) => void) | undefined;
    try {
      Object.defineProperty(hit.proto, "domain", {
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
      });
    } catch {
    }
  }
}
