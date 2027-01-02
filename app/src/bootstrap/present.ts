import { installToString, isNativeMarked, nativeFn, nativeGetter, nativeSetter, nativeValue } from "./native";

type Obj = Record<string, any>;
type Kind = "m" | "g" | "v";
type Row = [Obj, string, Kind];
type Shape = [string, number, string, string];

const shapes = new WeakMap<object, Map<string, Shape>>();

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
  const add = (h: any, g?: string, m?: string, v?: string) => {
    if (!h) return;
    if (g) for (const k of g.split(" ")) r.push([h as Obj, k, "g"]);
    if (m) for (const k of m.split(" ")) r.push([h as Obj, k, "m"]);
    if (v) for (const k of v.split(" ")) r.push([h as Obj, k, "v"]);
  };
  const anc = "protocol host hostname port pathname search hash origin";
  const P = (n: string) => w[n]?.prototype;
  add(w, "parent origin cookieStore localStorage sessionStorage indexedDB caches frameElement name onmessage onstorage", "postMessage fetch open eval addEventListener removeEventListener", "BroadcastChannel WebSocket EventSource Function URL Worker SharedWorker");
  add(w.navigator, "", "sendBeacon");
  add(P("Window"), "", "addEventListener removeEventListener");
  add(P("Node"), "baseURI textContent", "appendChild insertBefore");
  add(P("Element"), "", "getAttribute attachShadow");
  add(P("HTMLAnchorElement"), anc + " href", "toString setAttribute");
  add(P("HTMLAreaElement"), anc, "toString");
  add(P("SVGAElement"), "href");
  add(P("HTMLIFrameElement"), "src srcdoc sandbox contentWindow contentDocument", "setAttribute");
  add(P("DOMTokenList"), "", "add");
  add(P("HTMLMetaElement"), "content");
  add(P("HTMLScriptElement"), "src integrity textContent text innerText", "setAttribute");
  add(P("HTMLLinkElement"), "href integrity", "setAttribute");
  add(P("HTMLImageElement"), "src");
  add(P("StyleSheet"), "href");
  add(P("HTMLFormElement"), "action", "submit requestSubmit setAttribute");
  add(P("Document"), "URL documentURI baseURI referrer domain cookie", "write writeln");
  add(P("Location"), "", "reload");
  add(P("History"), "", "pushState replaceState");
  add(P("ServiceWorkerContainer"), "onmessage", "addEventListener removeEventListener");
  add(P("Navigator"), "webdriver serviceWorker");
  add(P("XMLHttpRequest"), "responseURL", "open setRequestHeader send abort");
  add(w.document, "cookie referrer");
  add(w.trustedTypes, "", "createPolicy");
  add(w.__zl, anc + " href ancestorOrigins", "assign replace reload toString");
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
  const zl = w.__ZL;
  const keepNativeEval =
    zl?.evalRewrite === "on" && zl?.evalSentinel === "on" && zl?.noEval !== "on";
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
        const g = typeof d.get === "function" && !isNativeMarked(d.get) ? nativeGetter(k, d.get, s[2]) : undefined;
        const st = typeof d.set === "function" && !isNativeMarked(d.set) ? nativeSetter(k, d.set, s[3]) : undefined;
        if (g || st) Object.defineProperty(h, k, { ...d, get: g || d.get, set: st || d.set });
      } else if (!(k === "eval" && keepNativeEval) && typeof d.value === "function" && !isNativeMarked(d.value)) {
        const f = kind === "v" ? nativeValue(d.value, s[0], s[1]) : nativeFn(d.value, s[0], s[1]);
        Object.defineProperty(h, k, { ...d, value: f });
      }
    } catch {
    }
  }
  installToString(w);
}
