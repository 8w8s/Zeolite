import { NativeURL } from "./anchorshim";
import { nativeGetter } from "./native";
import { swc } from "./siteid";

export function deletionShaped(v: string): boolean {
  let maxAge: number | null = null;
  let expires: number | null = null;
  for (const part of v.split(";").slice(1)) {
    const i = part.indexOf("=");
    const key = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? "" : part.slice(i + 1).trim();
    if (key === "max-age" && /^-?[0-9]+$/.test(val)) maxAge = Number(val);
    else if (key === "expires") {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) expires = t;
    }
  }
  if (maxAge !== null) return maxAge <= 0;
  return expires !== null && expires <= Date.now();
}

export function domainAllowed(raw: string, doc: Document = document): boolean {
  let dom = "";
  for (const part of raw.split(";").slice(1)) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim().toLowerCase() === "domain") {
      dom = part.slice(i + 1).trim().toLowerCase().replace(/^\./, "");
    }
  }
  if (!dom) return true;
  let host = "";
  try {
    const w = ((doc as { defaultView?: Record<string, unknown> | null }).defaultView ??
      (globalThis as Record<string, unknown>)) as Record<string, unknown>;
    const zlHost = (w.__zl as { hostname?: unknown } | undefined)?.hostname;
    if (typeof zlHost === "string" && zlHost) host = zlHost.toLowerCase();
    else if (typeof w.__zlVO === "string" && w.__zlVO) host = new NativeURL(w.__zlVO).hostname.toLowerCase();
    else {
      const lh = (w.location as { hostname?: unknown } | undefined)?.hostname;
      if (typeof lh === "string" && lh) host = lh.toLowerCase();
    }
  } catch {
  }
  if (!dom.includes(".")) {
    if (host ? host.includes(".") : dom !== "localhost") return false;
  }
  if (host && host !== dom && !host.endsWith("." + dom)) return false;
  return true;
}

export function applyCookie(site: string, doc: Document = document): void {

{
 const ctl0 = swc();
 if (ctl0 && site) {
 let cur = "";

 let lastAsk = 0;

 let armed = ctl0;
 let ch = new MessageChannel();
 /* a service worker restart kills the port, so re-arm before every write */
 const wire = () => {
 ch.port1.onmessage = (ev) => {
 const d = ev.data as { cookie?: string };
 if (typeof d.cookie === "string") cur = d.cookie;
 };
 armed.postMessage({ type: "zl:docCookie" }, [ch.port2]);
 };
 wire();
 const sy = (set?: string) => {
 const now = swc();
 if (now && now !== armed) {
 armed = now;
 try { ch.port1.close(); } catch {}
 ch = new MessageChannel();
 wire();
 }
 try { ch.port1.postMessage({ set }); } catch {  }
 };
 try {

 const getCookie = (): string => {
 const now = Date.now();
 if (now - lastAsk > 50) {
 lastAsk = now;
 sy();
 }
 return cur;
 };
 const setCookie = (v: unknown): void => {
 const raw = String(v);
 const pair = raw.split(";")[0];
 const eq = pair.indexOf("=");
 if (eq === 0) return;
 const name = (eq > 0 ? pair.slice(0, eq) : pair).trim();
 if (!name) return;
 if (!domainAllowed(raw, doc)) {
 sy(raw);
 return;
 }
 const val = eq > 0 ? pair.slice(eq + 1).trim() : "";
 const keep = (cur ? cur.split("; ") : []).filter((p) => {
 const i = p.indexOf("=");
 return (i < 0 ? p : p.slice(0, i)) !== name;
 });

 if (!deletionShaped(raw)) keep.push(name + "=" + val);
 cur = keep.join("; ");
 sy(raw);
 };
 const wrappedGet = nativeGetter("cookie", getCookie) ?? getCookie;
 Object.defineProperty(doc, "cookie", {
 configurable: true,
 get: wrappedGet,
 set: setCookie,
 });
 // Wrap Document.prototype.cookie so prototype descriptor access cannot
 // bypass the virtual jar and leak into the real engine-origin cookie jar.
 const docProto = (doc.defaultView as { Document?: { prototype?: object } } | null | undefined)?.Document?.prototype;
 if (docProto) {
  const pd = Object.getOwnPropertyDescriptor(docProto, "cookie");
  if (pd?.configurable && typeof pd.get === "function" && typeof pd.set === "function" && !(pd.get as { __zlCk?: number }).__zlCk) {
   const origGet = pd.get;
   const origSet = pd.set;
   const protoGet = function (this: unknown): string {
    return this === doc ? getCookie() : origGet.call(this);
   };
   const wrappedProtoGet = nativeGetter("cookie", protoGet) ?? protoGet;
   (wrappedProtoGet as { __zlCk?: number }).__zlCk = 1;
   const protoSet = function (this: unknown, v: unknown): void {
    if (this === doc) setCookie(v);
    else origSet.call(this, v);
   };
   try {
    Object.defineProperty(docProto, "cookie", {
     configurable: true,
     enumerable: pd.enumerable,
     get: wrappedProtoGet,
     set: protoSet,
    });
   } catch {  }
  }
 }
 sy();
 } catch {  }
 }
}

}
