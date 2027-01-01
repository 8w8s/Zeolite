const ANCHOR_TD = new TextDecoder();
import { controlQuery } from "./controlquery";
import { markNative, nativeGetter } from "./native";

type AnyRecord = Record<string, any>;

export const NativeURL = URL;

const memo = new Map<string, string>();
const MEMO_MAX = 512;
const originMemo = new Map<string, string>();

const elMemo = new WeakMap<AnyRecord, { attr: string; dest: string }>();

const inflight = new Set<string>();
const BATCH_MAX = 64;
const SCAN_DEBOUNCE = 80;

const HARVEST_RE = /(?:https?:\/\/|\/zl\/)[^\s"'`<>{}\\]+/g;

const harvested = new WeakSet<AnyRecord>();

const wrappedUrls = new WeakSet<object>();

const ROUTE_SEG_RE = /^[A-Za-z0-9_-]{12,}$/;
const ROUTE_NAVH_RE = /[?&]zlNavh=[A-Za-z0-9_-]{12,}/;

function routeShaped(v: string): boolean {
  if (!v.includes("/") && !v.includes("zlNavh=") && !v.startsWith("__zl_")) return false;
  if (v.includes("zlNavh=") && ROUTE_NAVH_RE.test(v)) return true;
  let start = 0;
  const firstSlash = v.indexOf("/");
  let delim = firstSlash;
  const firstQ = v.indexOf("?");
  if (firstQ >= 0 && (delim < 0 || firstQ < delim)) delim = firstQ;
  const firstH = v.indexOf("#");
  if (firstH >= 0 && (delim < 0 || firstH < delim)) delim = firstH;
  const colon = v.charCodeAt(0) === 47 ? -1 : v.indexOf(":");
  if (colon > 0 && (delim < 0 || colon < delim)) {
    if (v.charCodeAt(colon + 1) === 47 && v.charCodeAt(colon + 2) === 47) {
      const slash = v.indexOf("/", colon + 3);
      if (slash < 0) return false;
      start = slash;
    } else {
      return false;
    }
  } else if (v.charCodeAt(0) === 47 && v.charCodeAt(1) === 47) {
    const slash = v.indexOf("/", 2);
    if (slash < 0) return false;
    start = slash;
  }
  let end = v.indexOf("?", start);
  const hash = v.indexOf("#", start);
  if (hash >= 0 && (end < 0 || hash < end)) end = hash;
  if (end < 0) end = v.length;
  if (v.startsWith("/__zl_", start) || (start === 0 && v.startsWith("__zl_"))) return true;
  const s1 = v.charCodeAt(start) === 47 ? v.indexOf("/", start + 1) : v.indexOf("/", start);
  if (s1 < 0 || s1 >= end) return false;
  const s2 = v.indexOf("/", s1 + 1);
  const segEnd = s2 >= 0 && s2 < end ? s2 : end;
  if (segEnd - (s1 + 1) < 12) return false;
  return ROUTE_SEG_RE.test(v.slice(s1 + 1, segEnd));
}

function splitPrefixOf(v: string): [string, string] | null {
  try {
    const u = new NativeURL(v, "http://z/");
    const parts = u.pathname.split("/");
    if (parts.length > 3 && /^[A-Za-z0-9_-]{12,}$/.test(parts[2] ?? "")) {
      const pref = "/" + parts[1] + "/" + parts[2];
      const tail = u.pathname.slice(pref.length) + u.search + u.hash;
      return [pref, tail];
    }
  } catch {}
  return null;
}

function memoSet(k: string, v: string): void {
  memo.delete(k);
  memo.set(k, v);
  if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value!);
  if (v) {
    const sp = splitPrefixOf(k);
    if (sp && v.endsWith(sp[1]) && v.length > sp[1].length) {
      const orig = v.slice(0, v.length - sp[1].length);
      if (/^https?:\/\/[^/]+$/.test(orig)) { if (originMemo.size >= MEMO_MAX) { const k = originMemo.keys().next().value; if (k !== undefined) originMemo.delete(k); } originMemo.set(sp[0], orig); }
    }
  }
}

let realm: AnyRecord | null = null;

let nativeGetAttr: ((this: AnyRecord, n: string) => string | null) | null = null;
let scanTimer: ReturnType<typeof setTimeout> | null = null;
let scanning = false;
const dirty = new Set<AnyRecord>();
const attrDirty = new Set<AnyRecord>();
let fullScan = false;

function scheduleScan(full = true): void {
  if (full) { fullScan = true; dirty.clear(); attrDirty.clear(); }
  if (scanTimer !== null || scanning || !realm) return;
  scanTimer = setTimeout(() => {
    scanTimer = null;
    scan();
  }, SCAN_DEBOUNCE);
}

function scan(): void {
  scanning = true;
  try {
    const w = realm;
    const doc = w && w.document;
    if (!doc || typeof doc.querySelectorAll !== "function") return;
    const isFull = fullScan || (!dirty.size && !attrDirty.size);
    const roots: AnyRecord[] = isFull ? [doc] : [...dirty];
    const attrs: AnyRecord[] = isFull ? [] : [...attrDirty];
    fullScan = false;
    dirty.clear();
    attrDirty.clear();
    const batch = new Set<string>();
    const rows: Array<[AnyRecord, string, string]> = [];
    let more = false;
    const checkAttr = (n: AnyRecord, attrName: string): boolean => {
      const g = nativeGetAttr ?? n.getAttribute;
      let a: string;
      try { a = g.call(n, attrName); } catch { return true; }
      if (!a || elMemo.get(n)?.attr === a) return true;
      if (batch.size >= BATCH_MAX) { more = true; return false; }
      let abs = a;
      try { abs = new NativeURL(a, w!.location.href).href; } catch {}
      let matched = false;
      for (const r of a === abs ? [a] : [a, abs]) {
        if (!routeShaped(r)) continue;
        matched = true;
        const hit = memo.get(r);
        if (hit !== undefined) elMemo.set(n, { attr: a, dest: hit });
        else if (!inflight.has(r)) { batch.add(r); rows.push([n, a, r]); }
      }
      if (!matched) elMemo.set(n, { attr: a, dest: "" });
      return true;
    };
    const checkScript = (n: AnyRecord): boolean => {
      if (harvested.has(n)) return true;
      const t = typeof n.textContent === "string" ? n.textContent : "";
      if (!t || t.length > 262144 || (!t.includes("http") && !t.includes("/zl/"))) { harvested.add(n); return true; }
      for (const m of t.match(HARVEST_RE) ?? []) {
        if (!routeShaped(m) || memo.has(m) || inflight.has(m)) continue;
        if (batch.size >= BATCH_MAX) { more = true; return false; }
        batch.add(m);
      }
      harvested.add(n);
      return true;
    };
    const STYLE_ROUTE_RE = /\/j\/[A-Za-z0-9_-]{16,}[^\s"'<>()]*/g;
    const checkStyle = (n: AnyRecord): boolean => {
      if (harvested.has(n)) return true;
      const t = typeof n.textContent === "string" ? n.textContent : "";
      if (!t || t.length > 1048576 || !t.includes("/j/")) { harvested.add(n); return true; }
      const matches = t.match(STYLE_ROUTE_RE) ?? [];
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (!routeShaped(m) || memo.has(m) || inflight.has(m)) continue;
        if (batch.size >= BATCH_MAX) { more = true; return false; }
        batch.add(m);
      }
      harvested.add(n);
      return true;
    };
    const qsa = (root: AnyRecord, sel: string): ArrayLike<AnyRecord> => {
      try {
        const list = root.querySelectorAll(sel);
        return list && typeof list.length === "number" ? list : [];
      } catch {
        return [];
      }
    };
    for (const node of attrs) {
      const tag = String(node.tagName ?? "").toUpperCase();
      if (tag === "SCRIPT" || tag === "IFRAME" || tag === "IMG") {
        if (!checkAttr(node, "src")) break;
      } else if (tag === "LINK" || tag === "A" || tag === "AREA" || tag === "BASE") {
        if (!checkAttr(node, "href")) break;
      }
    }
    const sels = [["script[src],iframe[src]", "src"], ["link[href],a[href],area[href],base[href]", "href"], ["img[src]", "src"]] as const;
    for (const root of roots) {
      if (root !== doc) {
        const tag = String(root.tagName ?? "").toUpperCase();
        if (tag === "SCRIPT" || tag === "IFRAME" || tag === "IMG") {
          if (!checkAttr(root, "src")) break;
          if (tag === "SCRIPT" && !checkScript(root)) break;
        } else if (tag === "STYLE") {
          if (!checkStyle(root)) break;
        } else if (tag === "LINK" || tag === "A" || tag === "AREA" || tag === "BASE") {
          if (!checkAttr(root, "href")) break;
        }
        if (root.childElementCount === 0 || typeof root.querySelectorAll !== "function") continue;
      }
      for (const [sel, attrName] of sels) {
        const list = qsa(root, sel);
        for (let i = 0; i < list.length; i++) {
          if (!checkAttr(list[i], attrName)) break;
        }
      }
      const inlineScripts = qsa(root, "script:not([src])");
      for (let i = 0; i < inlineScripts.length; i++) {
        if (!checkScript(inlineScripts[i])) break;
      }
      const styles = qsa(root, "style");
      for (let i = 0; i < styles.length; i++) {
        if (!checkStyle(styles[i])) break;
      }
    }
    if (batch.size) decodeBatch([...batch], more, (r, d) => {
      for (const [n, a, route] of rows) if (route === r) elMemo.set(n, { attr: a, dest: d ?? "" });
    });
  } finally { scanning = false; }
}

function decodeBatch(
  routes: string[],
  more: boolean,
  fill?: (route: string, dest: string | null) => void,
): void {
  const uniq: string[] = [];
  let overflow = false;
  for (const r of routes) {
    if (memo.has(r) || inflight.has(r)) continue;
    if (uniq.length >= BATCH_MAX + 1) {
      overflow = true;
      break;
    }
    inflight.add(r);
    uniq.push(r);
  }
  if (!uniq.length) return;
  const needMore = more || overflow;
  controlQuery({ type: "zl:decodeRoutes", routes: uniq }, data => {
    for (const r of uniq) inflight.delete(r);
    const d = (data ?? {}) as { ok?: boolean; dests?: unknown[] };
    if (!d.ok || !Array.isArray(d.dests)) return;
    for (let i = 0; i < uniq.length && i < d.dests.length; i++) {
      const dst = d.dests[i];
      memoSet(uniq[i], typeof dst === "string" ? dst : "");
      if (fill) fill(uniq[i], typeof dst === "string" ? dst : null);
    }

    if (needMore) scheduleScan();
  });

}

function navMarkerDest(v: string): string | undefined {
  try {
    const u = new NativeURL(v, "http://z/");
    if (!u.pathname.startsWith("/__zl_nav__/")) return undefined;
    const raw = u.pathname.slice("/__zl_nav__/".length).split("/")[0] ?? "";
    if (!raw || raw.length > 4096) return undefined;
    const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
    const bin = atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dest = ANCHOR_TD.decode(bytes);
    if (!/^https?:\/\//i.test(dest)) return undefined;
    const out = u.search ? (dest.includes("?") ? dest + "&" + u.search.slice(1) : dest + u.search) : dest;
    return u.hash && !out.includes("#") ? out + u.hash : out;
  } catch {
    return undefined;
  }
}

export function anchorVirtual(v: string): string | undefined {
  const hit = memo.get(v);
  if (hit !== undefined) return hit === "" ? undefined : hit;
  if (!routeShaped(v)) return undefined;
  const nav = navMarkerDest(v);
  if (nav !== undefined) {
    memoSet(v, nav);
    return nav;
  }
  const sp = splitPrefixOf(v);
  if (sp) {
    const orig = originMemo.get(sp[0]);
    if (orig) return orig + sp[1];
  }
  if (!scanTimer && !scanning) decodeBatch([v], false);
  else scheduleScan();
  return undefined;
}

export function applyAnchorShim(w: Record<string, unknown>): void {
  realm = w as AnyRecord;
  const doc = (w as AnyRecord).document as AnyRecord | undefined;
  if (doc) {
    scheduleScan();
    if (doc.readyState === "loading" && typeof (w as AnyRecord).addEventListener === "function") {
      try {
        (w as AnyRecord).addEventListener("DOMContentLoaded", scheduleScan, { once: true });
      } catch {

      }
    }
  }
  const MO = (w as AnyRecord).MutationObserver as
    | (new (cb: (muts?: Array<{ type?: string; target?: AnyRecord; addedNodes?: ArrayLike<AnyRecord> }>) => void) => { observe(t: AnyRecord, o: AnyRecord): void })
    | undefined;
  if (MO && doc && doc.documentElement) {
    try {
      new MO((muts) => {
        if (!Array.isArray(muts)) { scheduleScan(true); return; }
        let hit = false;
        for (const m of muts) {
          if (m.type === "attributes") {
            if (m.target && m.target.nodeType === 1) { attrDirty.add(m.target); hit = true; }
          } else if (m.addedNodes) {
            for (let i = 0; i < m.addedNodes.length; i++) {
              const n = m.addedNodes[i];
              if (!n || n.nodeType !== 1) continue;
              if (n.childElementCount === 0) {
                const tag = String(n.tagName ?? "").toUpperCase();
                if (tag !== "SCRIPT" && tag !== "IFRAME" && tag !== "IMG" && tag !== "LINK" && tag !== "A" && tag !== "AREA" && tag !== "BASE") continue;
              }
              dirty.add(n); hit = true;
            }
          }
        }
        if (hit) scheduleScan(dirty.size + attrDirty.size > 512);
      }).observe(doc.documentElement, {
        childList: true,
        subtree: true, attributes: true, attributeFilter: ["href", "src"],
      });
    } catch {

    }
  }
  const ES = (w as AnyRecord).Element as AnyRecord | undefined;
  const proto = ES && ES.prototype;
  if (!proto) return;
  const O = proto.getAttribute;
  if (typeof O !== "function") return;
  nativeGetAttr = O;
  proto.getAttribute = function (this: AnyRecord, n: string) {
    const v = O.call(this, n);
    if (v === null) return v;
    const len = typeof n === "string" ? n.length : 0;
    if (len !== 3 && len !== 4) return v;
    const low = n === "href" || n === "src" ? n : n.toLowerCase();
    if (low !== "href" && low !== "src") return v;
    const tag = typeof this.tagName === "string" ? this.tagName.toUpperCase() : "";
    if (
      (low === "href" && (tag === "A" || tag === "AREA" || tag === "LINK" || tag === "BASE")) ||
      (low === "src" && (tag === "SCRIPT" || tag === "IFRAME" || tag === "IMG"))
    ) {
      if (((tag === "SCRIPT" && low === "src") || (tag === "LINK" && low === "href")) && v.includes("/_next/static/")) {
        return v;
      }
      if ((tag === "IFRAME" && low === "src") || (low === "href" && (tag === "A" || tag === "AREA" || tag === "LINK"))) {
        const pat = v.indexOf("/__zl_prel__/");
        if (pat >= 0) {
          try {
            const dec = decodeURIComponent(v.slice(pat + 13).split(/[?#]/)[0]);
            if (dec.startsWith("/")) return dec;
          } catch {}
        }
      }
      const e = elMemo.get(this);
      const hit = e && e.attr === v ? e.dest : memo.get(v);
      if (hit) return hit;
      const dec = anchorVirtual(v);
      if (dec) return dec;
      return v;
    }
    return v;
  };

  for (const C of [(w as AnyRecord).HTMLScriptElement, (w as AnyRecord).HTMLIFrameElement, (w as AnyRecord).HTMLImageElement]) {
    const sp = C?.prototype;
    const sd = sp && Object.getOwnPropertyDescriptor(sp, "src");
    if (!sd?.get || !sd.configurable) continue;
    const natGet = sd.get as (this: AnyRecord) => string;
    Object.defineProperty(sp, "src", {
      ...sd,
      get: nativeGetter("src", function (this: AnyRecord): string {
        const raw = natGet.call(this);
        if (!raw) return raw;
        const d = elMemo.get(this)?.dest || anchorVirtual(raw);
        if (d) return d;
        const vo = (w as AnyRecord).__zlVO;
        const orig = (w as AnyRecord).location?.origin;
        return typeof vo === "string" && vo && orig && raw.startsWith(orig + "/") && !routeShaped(raw)
          ? vo + raw.slice(orig.length)
          : raw;
      }),
    });
  }

  for (const C of [(w as AnyRecord).HTMLLinkElement, (w as AnyRecord).HTMLBaseElement]) {
    const llProto = C?.prototype;
    const llDesc = llProto && Object.getOwnPropertyDescriptor(llProto, "href");
    if (!llDesc?.get || !llDesc.configurable) continue;
    const natHref = llDesc.get as (this: AnyRecord) => string;
    Object.defineProperty(llProto, "href", {
      ...llDesc,
      get: nativeGetter("href", function (this: AnyRecord): string {
        const raw = natHref.call(this);
        if (!raw) return raw;
        const d = elMemo.get(this)?.dest || anchorVirtual(raw);
        if (d) return d;
        const vo = (w as AnyRecord).__zlVO;
        const orig = (w as AnyRecord).location?.origin;
        return typeof vo === "string" && vo && orig && raw.startsWith(orig + "/") && !routeShaped(raw)
          ? vo + raw.slice(orig.length)
          : raw;
      }),
    });
  }

  const ssProto = (w as AnyRecord).StyleSheet?.prototype;
  const ssDesc = ssProto && Object.getOwnPropertyDescriptor(ssProto, "href");
  if (ssDesc?.get && ssDesc.configurable) {
    const natHref = ssDesc.get as (this: AnyRecord) => string | null;
    Object.defineProperty(ssProto, "href", {
      ...ssDesc,
      get: nativeGetter("href", function (this: AnyRecord): string | null {
        const raw = natHref.call(this);
        if (!raw) return raw;
        const owner = this.ownerNode as AnyRecord | null | undefined;
        const d = (owner && elMemo.get(owner)?.dest) || anchorVirtual(raw);
        if (d) return d;
        const vo = (w as AnyRecord).__zlVO;
        const orig = (w as AnyRecord).location?.origin;
        return typeof vo === "string" && vo && orig && raw.startsWith(orig + "/") && !routeShaped(raw)
          ? vo + raw.slice(orig.length)
          : raw;
      }),
    });
  }

  for (const C of [(w as AnyRecord).HTMLAnchorElement, (w as AnyRecord).HTMLAreaElement]) {
    const hp = C && C.prototype;
    if (!hp) continue;
    for (const prop of "protocol host hostname port pathname search hash origin".split(" ")) {
      const d = Object.getOwnPropertyDescriptor(hp, prop);
      if (!d || !d.get) continue;
      Object.defineProperty(hp, prop, { ...d, get: (nativeGetter(prop, function (this: AnyRecord) {
        try {
          const href = String(this.href ?? "");
          if (!href) return d.get!.call(this);
          const zlHref = ((w as AnyRecord).__zl as { href?: unknown } | undefined)?.href;
          const base = typeof zlHref === "string" && zlHref ? zlHref : (w as AnyRecord).location?.href;
          let u = base ? new NativeURL(href, base) : new NativeURL(href);
          const vo = (w as AnyRecord).__zlVO;
          const orig = (w as AnyRecord).location?.origin;
          if (typeof vo === "string" && vo && orig && u.origin === orig && !routeShaped(u.href)) {
            u = new NativeURL(vo + u.pathname + u.search + u.hash);
          }
          return (u as unknown as AnyRecord)[prop];
        }
        catch { return d.get!.call(this); }
      }) ?? undefined) });
    }
    if (Object.getOwnPropertyDescriptor(hp, "toString")?.value) hp.toString = markNative(function(this: AnyRecord) { return String(this.href); }, "toString");
  }

  const SAE = (w as AnyRecord).SVGAElement as AnyRecord | undefined;
  if (SAE && SAE.prototype) {
    const sd = Object.getOwnPropertyDescriptor(SAE.prototype, "href");
    if (sd && typeof sd.get === "function") {
      const nativeSvgGet = sd.get as (this: AnyRecord) => AnyRecord;
      Object.defineProperty(SAE.prototype, "href", {
        configurable: true,
        enumerable: true,
        get: (nativeGetter("href", function (this: AnyRecord) {
          const raw = nativeSvgGet.call(this);
          const b = raw && typeof raw.baseVal === "string" ? raw.baseVal : "";
          const v = b ? anchorVirtual(b) : undefined;
          if (v === undefined) return raw;
          return {
            get baseVal() {
              return v;
            },
            set baseVal(x: string) {
              try {
                raw.baseVal = x;
              } catch {
              }
            },
            get animVal() {
              return v;
            },
          };
        }) ?? undefined),
      });
    }
  }

  if ((w as AnyRecord).__ZL?.locationOrigin === "virtual") {
    const elProto = (w as AnyRecord).Element?.prototype as AnyRecord | undefined;
    const orig = typeof (w as AnyRecord).location?.origin === "string" ? String((w as AnyRecord).location.origin) : "";
    const escOrig = orig ? orig.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
    const htmlUrlRe = escOrig
      ? new RegExp(`(?:${escOrig})?(?:\\/[^\\s"'<>()]*\\/__zl_prel__\\/[^\\s"'<>()]+|\\/(?:j\\/[A-Za-z0-9_-]{16,}|__zl_nav__\\/)[^\\s"'<>()]*)`, "g")
      : /(?:\/[^\s"'<>()]*\/__zl_prel__\/[^\s"'<>()]+|\/(?:j\/[A-Za-z0-9_-]{16,}|__zl_nav__\/)[^\s"'<>()]*)/g;
    const unrewriteMarkup = (raw: string): string => {
      if (!raw) return raw;
      if ((orig && raw.indexOf(orig) < 0) && raw.indexOf("/__zl_") < 0 && raw.indexOf("/j/") < 0) {
        return raw;
      }
      return raw.replace(htmlUrlRe, (m) => {
        const hadAmp = m.includes("&amp;");
        const clean = hadAmp ? m.replace(/&amp;/g, "&") : m;
        let out: string | undefined;
        const prelIdx = clean.indexOf("/__zl_prel__/");
        if (prelIdx >= 0) {
          try {
            const dec = decodeURIComponent(clean.slice(prelIdx + 13).split(/[?#]/)[0]);
            if (dec.startsWith("/")) out = dec;
          } catch {}
        } else {
          out =
            memo.get(clean) ??
            (orig && clean.startsWith(orig) ? memo.get(clean.slice(orig.length)) : undefined) ??
            anchorVirtual(clean);
        }
        if (!out) return m;
        return hadAmp ? out.replace(/&/g, "&amp;") : out;
      });
    };
    if (elProto) {
      for (const prop of ["innerHTML", "outerHTML"] as const) {
        const desc = Object.getOwnPropertyDescriptor(elProto, prop);
        if (!desc?.get || !desc.configurable) continue;
        const natGet = desc.get as (this: AnyRecord) => string;
        const wrappedGet = function (this: AnyRecord): string {
          return unrewriteMarkup(natGet.call(this));
        };
        Object.defineProperty(elProto, prop, {
          ...desc,
          get: nativeGetter(prop, wrappedGet) ?? wrappedGet,
        });
      }
    }
  }
}

export function urlVirtual(v: string): string | undefined {
  const hit = memo.get(v);
  if (hit !== undefined) return hit === "" ? undefined : hit;
  if (!routeShaped(v)) return undefined;
  const nav = navMarkerDest(v);
  if (nav !== undefined) {
    memoSet(v, nav);
    return nav;
  }
  const sp = splitPrefixOf(v);
  if (sp) {
    const orig = originMemo.get(sp[0]);
    if (orig) return orig + sp[1];
  }
  decodeBatch([v], false);
  return undefined;
}

export function applyUrlShim(w: Record<string, unknown>): void {
  const NU = (w as AnyRecord).URL as
    | (new (input: string | URL, base?: string | URL) => URL)
    | undefined;
  if (!NU || typeof NU !== "function") return;
  if (wrappedUrls.has(NU as object)) return;
  const Wrapped = function (input: string | URL, base?: string | URL): URL {
    if (!new.target) throw new TypeError("Failed to construct 'URL': Please use the 'new' operator");
    const s = typeof input === "string" ? input : String(input ?? "");
    const d = urlVirtual(s);
    if (d !== undefined) return new NativeURL(d);
    return Reflect.construct(NU, [input, base], new.target);
  } as AnyRecord;
  wrappedUrls.add(Wrapped);
  const rec = NU as unknown as AnyRecord;

  for (const k of Object.getOwnPropertyNames(rec)) {
    if (k === "prototype" || k === "length" || k === "name") continue;
    const fn = rec[k];
    if (typeof fn === "function") Wrapped[k] = fn;
  }
  if (typeof rec.canParse === "function") {
    Wrapped.canParse = (input: string | URL, base?: string | URL): boolean =>
      urlVirtual(String(input ?? "")) !== undefined || rec.canParse(input, base);
  }
  if (typeof rec.parse === "function") {
    Wrapped.parse = function (input: string | URL, base?: string | URL): URL | null {
      try {
        const s = typeof input === "string" ? input : String(input ?? "");
        const d = urlVirtual(s);
        if (d !== undefined) return new NativeURL(d);
        return Reflect.construct(NU, [input, base]);
      } catch {
        return null;
      }
    };
  }
  try { Wrapped.prototype = rec.prototype; } catch {  }
  (w as AnyRecord).URL = Wrapped;
}
