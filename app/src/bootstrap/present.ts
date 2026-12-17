import { installToString, nativeFn, nativeGetter, nativeSetter, nativeValue } from "./native";

type Obj = Record<string, any>;
type Kind = "m" | "g" | "v";
type Row = [Obj, string, Kind];
type Shape = [string, number, string, string];

const shapes = new Map<object, Map<string, Shape>>();

function walk(o: any, k: string): PropertyDescriptor | undefined {
  for (; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    if (d) return d;
  }
  return undefined;
}

function shape(d: PropertyDescriptor | undefined, k: string): Shape {
  const v = d && d.value;
  const f = typeof v === "function" ? v : null;
  const g = d && typeof d.get === "function" ? d.get : null;
  const s = d && typeof d.set === "function" ? d.set : null;
  return [f ? f.name || k : k, f ? f.length : 0, (g && g.name) || "get " + k, (s && s.name) || "set " + k];
}

function rows(w: Obj): Row[] {
  const r: Row[] = [];
  const add = (h: any, keys: string[], k: Kind) => {
    if (!h) return;
    for (const key of keys) r.push([h as Obj, key, k]);
  };
  const anchor = ["protocol", "host", "hostname", "port", "pathname", "search", "hash", "origin"];
  const proto = (n: string) => {
    const c = w[n];
    return c && (c as any).prototype;
  };
  add(w, ["postMessage", "fetch", "addEventListener", "removeEventListener"], "m");
  add(w, ["parent", "origin", "cookieStore", "localStorage", "sessionStorage", "indexedDB", "caches", "frameElement"], "g");
  add(w, ["name", "onmessage", "onstorage"], "g");
  add(w, ["BroadcastChannel", "WebSocket", "Function", "URL"], "v");
  add(proto("Window"), ["addEventListener", "removeEventListener"], "m");
  add(proto("Node"), ["baseURI"], "g");
  add(proto("Element"), ["getAttribute"], "m");
  add(proto("HTMLAnchorElement"), anchor, "g");
  add(proto("HTMLAreaElement"), anchor, "g");
  add(proto("HTMLAnchorElement"), ["toString"], "m");
  add(proto("HTMLAreaElement"), ["toString"], "m");
  add(proto("SVGAElement"), ["href"], "g");
  add(proto("HTMLIFrameElement"), ["src", "srcdoc", "contentWindow", "contentDocument"], "g");
  add(proto("HTMLMetaElement"), ["content"], "g");
  add(proto("HTMLScriptElement"), ["src", "integrity"], "g");
  add(proto("HTMLFormElement"), ["submit", "requestSubmit"], "m");
  add(proto("Document"), ["URL", "documentURI", "baseURI", "referrer", "domain"], "g");
  add(proto("Location"), ["reload"], "m");
  add(proto("Navigator"), ["webdriver"], "g");
  add(proto("XMLHttpRequest"), ["open", "setRequestHeader", "send", "abort"], "m");
  add(w.document, ["cookie", "referrer"], "g");
  add(w.trustedTypes, ["createPolicy"], "m");
  add(w.__zl, [...anchor, "href", "ancestorOrigins"], "g");
  add(w.__zl, ["assign", "replace", "reload", "toString"], "m");
  return r;
}

export function snapshotSurface(w: Obj): void {
  let list: Row[] = [];
  try {
    list = rows(w);
  } catch {
    return;
  }
  for (const [h, k] of list) {
    let m = shapes.get(h);
    if (!m) {
      m = new Map();
      shapes.set(h, m);
    }
    if (!m.has(k)) m.set(k, shape(walk(h, k), k));
  }
}

export function presentSurface(w: Obj): void {
  let list: Row[] = [];
  try {
    list = rows(w);
  } catch {
    return;
  }
  for (const [h, k, kind] of list) {
    const d = Object.getOwnPropertyDescriptor(h, k);
    if (!d) continue;
    const m = shapes.get(h);
    const s = (m && m.get(k)) || shape(walk(h, k), k);
    try {
      if (kind === "g") {
        const g = typeof d.get === "function" ? nativeGetter(k, d.get, s[2]) : undefined;
        const st = typeof d.set === "function" ? nativeSetter(k, d.set, s[3]) : undefined;
        if (g || st) Object.defineProperty(h, k, { ...d, get: g || d.get, set: st || d.set });
      } else if (typeof d.value === "function") {
        const f = kind === "v" ? nativeValue(d.value, s[0], s[1]) : nativeFn(d.value, s[0], s[1]);
        Object.defineProperty(h, k, { ...d, value: f });
      }
    } catch {
    }
  }
  installToString(w);
}
