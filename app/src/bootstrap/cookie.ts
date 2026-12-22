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
  if (maxAge !== null && maxAge <= 0) return true;
  return expires !== null && expires <= Date.now();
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
 ch = new MessageChannel();
 wire();
 }
 try { ch.port1.postMessage({ set }); } catch {  }
 };
 try {

 Object.defineProperty(doc, "cookie", {
 configurable: true,
 get: () => {
 const now = Date.now();
 if (now - lastAsk > 50) {
 lastAsk = now;
 sy();
 }
 return cur;
 },
 set: (v: unknown) => {
 const raw = String(v);
 const pair = raw.split(";")[0];
 const eq = pair.indexOf("=");
 if (eq === 0) return;
 const name = (eq > 0 ? pair.slice(0, eq) : pair).trim();
 if (!name) return;
 const val = eq > 0 ? pair.slice(eq + 1).trim() : "";
 const keep = (cur ? cur.split("; ") : []).filter((p) => {
 const i = p.indexOf("=");
 return (i < 0 ? p : p.slice(0, i)) !== name;
 });

 if (!deletionShaped(raw)) keep.push(name + "=" + val);
 cur = keep.join("; ");
 sy(raw);
 },
 });
 sy();
 } catch {  }
 }
}

}
