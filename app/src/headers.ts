import { encodeDest } from "./codec";

const HOSTILE = [
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "strict-transport-security",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  "origin-agent-cluster",
  "document-policy",
  "require-document-policy",
  "permissions-policy",
  "set-cookie",
  "set-cookie2",

  "content-encoding",
  "content-length",

  "link",
  "content-location",
  "x-original-url",

  "clear-site-data",

  "report-to",
  "nel",
  "reporting-endpoints",

  "timing-allow-origin",
];

const HOSTILE_SET = new Set(HOSTILE);

export function stripHostile(headers: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of headers) {
    if (!HOSTILE_SET.has(k)) out.append(k, v);
  }
  return out;
}

export function mapRefreshHeader(headers: Headers, dest: string): void {
  const refresh = headers.get("refresh");
  if (!refresh) return;

  // HTML refresh steps: delay, then ; , or space, then an optional url= before the target.
  const d = /^\s*[\d.]+(?:\s*[;,]|\s+)\s*/.exec(refresh);
  if (!d) return;
  let v = refresh.slice(d[0].length);
  const prefix = d[0].replace(/[;,]?\s*$/, "").trim();
  const u = /^url\s*=\s*/i.exec(v);
  if (u) v = v.slice(u[0].length);
  v = v.trim();
  if (!v) return;

  if (v.startsWith('"') || v.startsWith("'")) {
    const q = v[0]!;
    const end = v.indexOf(q, 1);
    v = end === -1 ? v.slice(1) : v.slice(1, end);
  } else {
    const semi = v.indexOf(";");
    if (semi !== -1) v = v.slice(0, semi).trim();
  }
  try {

    const full = new URL(v, dest);
    if (full.protocol !== "http:" && full.protocol !== "https:") {
      headers.delete("refresh");
      return;
    }
    const hash = full.hash;
    full.hash = "";
    headers.set("refresh", prefix + "; url=" + encodeDest(full.href) + hash);
  } catch {
    headers.delete("refresh");
  }
}

export function mapLocationHeader(headers: Headers, base: string): void {
  const loc = headers.get("location");
  if (!loc) return;
  try {
    const full = new URL(loc, base);
    if (full.protocol !== "http:" && full.protocol !== "https:") {
      headers.delete("location");
      return;
    }
    const hash = full.hash;
    full.hash = "";
    headers.set("location", encodeDest(full.href) + hash);
  } catch {
    headers.delete("location");
  }
}

export function charsetFromHeader(contentType: string): string | null {
  const m = /charset\s*=\s*"?([A-Za-z0-9:_-]+)"?/i.exec(contentType);
  return m ? m[1] : null;
}

const BOMS: Array<[number[], string]> = [
  [[0xef, 0xbb, 0xbf], "utf-8"],
  [[0xfe, 0xff], "utf-16be"],
  [[0xff, 0xfe], "utf-16le"],
];

function latin1(head: Uint8Array, max: number): string {
  let s = "";
  for (let i = 0; i < head.length && i < max; i++) s += String.fromCharCode(head[i]);
  return s;
}

export function resolveCharset(contentType: string, head: Uint8Array | null, html: boolean): string {
  const fromHeader = charsetFromHeader(contentType);

  if (head && head.length >= 2) {
    for (const [bom, label] of BOMS) {
      if (bom.every((b, i) => head[i] === b)) return label;
    }
  }
  if (fromHeader) return fromHeader;
  if (head) {
    let s = latin1(head, 1024);
    if (html) {
      // The prescan skips comments, so a commented-out old <meta charset> must not win.
      s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
      const m = /<meta[^>]*charset\s*=\s*["']?\s*([A-Za-z0-9:_-]+)/i.exec(s);
      if (m) return m[1];
    } else {
      const m = /^\s*@charset\s+"([^"]+)"/i.exec(s);
      if (m) return m[1];
    }
  }
  return html ? "windows-1252" : "utf-8";
}

const UTF8_DECODER = new TextDecoder("utf-8");

export function makeDecoder(label: string, streaming = true): TextDecoder {
  const norm = label.trim().toLowerCase();
  if (norm === "utf-8" || norm === "utf8") return streaming ? new TextDecoder("utf-8") : UTF8_DECODER;
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder("utf-8");
  }
}

export function decodeBody(buf: ArrayBuffer, contentType: string): string {
  const bytes = new Uint8Array(buf);
  const fromHeader = charsetFromHeader(contentType);
  if (fromHeader) {
    const hasBom =
      bytes.length >= 2 &&
      ((bytes[0] === 0xfe && bytes[1] === 0xff) ||
        (bytes[0] === 0xff && bytes[1] === 0xfe) ||
        (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf));
    if (!hasBom) return makeDecoder(fromHeader).decode(buf);
  } else if (
    bytes.length < 2 ||
    (bytes[0] !== 0xfe && bytes[0] !== 0xff && !(bytes[0] === 0xef && bytes[1] === 0xbb))
  ) {
    let p = 0;
    while (p < bytes.length && p < 64) {
      const c = bytes[p];
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c) p++;
      else break;
    }
    if (p >= bytes.length || bytes[p] !== 0x40 /* '@' */) {
      return UTF8_DECODER.decode(buf);
    }
  }
  return makeDecoder(resolveCharset(contentType, bytes, false)).decode(buf);
}

export function utf8ContentType(contentType: string): string {
  const ct = contentType.trim();
  if (!ct) return "text/html; charset=utf-8";
  if (/(?:^|;)\s*charset\s*=/i.test(ct)) return ct.replace(/((?:^|;)\s*)charset\s*=\s*[^;]*/i, "$1charset=utf-8");
  return ct + "; charset=utf-8";
}
