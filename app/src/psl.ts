import { PSL_ICANN, PSL_ICANN_EXC, PSL_PRIVATE, PSL_PRIVATE_EXC } from "./psl-data";

export interface PslOptions {
  allowPrivateDomains?: boolean;
}

const CACHE_MAX = 1024;
const suffixCache = new Map<string, string | null>();
const domainCache = new Map<string, string | null>();

export interface WasmPslCore {
  getPublicSuffix(input: string, allowPrivate: boolean): string | undefined;
  getDomain(input: string, allowPrivate: boolean): string | undefined;
}

let wasmPsl: WasmPslCore | null = null;

export function attachWasmPsl(core: WasmPslCore | null): void {
  wasmPsl = core;
  suffixCache.clear();
  domainCache.clear();
}

let icannRules: Set<string> | null = null;
let privRules: Set<string> | null = null;
let icannExc: Set<string> | null = null;
let privExc: Set<string> | null = null;

function decodeTree(src: string, out: Set<string>): void {
  if (!src) return;
  const stack: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    let start = i;
    while (i < n) {
      const ch = src.charCodeAt(i);
      if (ch === 44 /* , */ || ch === 40 /* ( */ || ch === 41 /* ) */ || ch === 43 /* + */) break;
      i++;
    }
    const label = src.slice(start, i);
    const ch = i < n ? src.charCodeAt(i) : 0;
    if (ch === 43 /* + */) {
      stack.push(label);
      out.add(buildDomain(stack));
      i++;
      if (i < n && src.charCodeAt(i) === 40 /* ( */) {
        i++;
      } else {
        stack.pop();
      }
    } else if (ch === 40 /* ( */) {
      stack.push(label);
      i++;
    } else {
      if (label.length > 0) {
        stack.push(label);
        out.add(buildDomain(stack));
        stack.pop();
      }
      if (ch === 44 /* , */) {
        i++;
      } else if (ch === 41 /* ) */) {
        while (i < n && src.charCodeAt(i) === 41 /* ) */) {
          stack.pop();
          i++;
        }
        if (i < n && src.charCodeAt(i) === 44 /* , */) i++;
      }
    }
  }
}

function buildDomain(revLabels: string[]): string {
  if (revLabels.length === 1) return revLabels[0]!;
  let out = revLabels[revLabels.length - 1]!;
  for (let j = revLabels.length - 2; j >= 0; j--) {
    out += "." + revLabels[j]!;
  }
  return out;
}

function ensureLoaded(): void {
  if (icannRules !== null) return;
  icannRules = new Set<string>();
  privRules = new Set<string>();
  icannExc = new Set<string>();
  privExc = new Set<string>();
  decodeTree(PSL_ICANN, icannRules);
  decodeTree(PSL_PRIVATE, privRules);
  decodeTree(PSL_ICANN_EXC, icannExc);
  decodeTree(PSL_PRIVATE_EXC, privExc);
}

function isIpLiteral(h: string): boolean {
  if (h.includes(":")) return true;
  let dots = 0;
  let seg = 0;
  let segLen = 0;
  for (let i = 0; i < h.length; i++) {
    const c = h.charCodeAt(i);
    if (c === 46 /* . */) {
      if (segLen === 0 || seg > 255) return false;
      dots++;
      seg = 0;
      segLen = 0;
    } else if (c >= 48 && c <= 57) {
      seg = seg * 10 + (c - 48);
      segLen++;
    } else {
      return false;
    }
  }
  return dots === 3 && segLen > 0 && seg <= 255;
}

function normalizeHost(input: string): string | null {
  if (!input) return null;
  let h = input.trim();
  if (!h) return null;
  if (h.includes("://")) {
    try {
      h = new URL(h).hostname;
    } catch {
      return null;
    }
  } else {
    const slash = h.indexOf("/");
    if (slash >= 0) h = h.slice(0, slash);
    const q = h.indexOf("?");
    if (q >= 0) h = h.slice(0, q);
    const hash = h.indexOf("#");
    if (hash >= 0) h = h.slice(0, hash);
    if (h.startsWith("[")) return null;
    const colon = h.indexOf(":");
    if (colon >= 0) h = h.slice(0, colon);
  }
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (!h || h.startsWith(".") || h.includes("..")) return null;
  h = h.toLowerCase();
  if (isIpLiteral(h)) return null;
  return h;
}

function cacheSet(map: Map<string, string | null>, key: string, val: string | null): void {
  if (map.size >= CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

function lookupSuffix(host: string, allowPrivate: boolean): string | null {
  ensureLoaded();
  const labels = host.split(".");
  const n = labels.length;
  let bestLabels = 0;
  let isExc = false;

  // Walk from longest suffix down to shortest (single TLD)
  for (let i = 0; i < n; i++) {
    const cand = i === 0 ? host : labels.slice(i).join(".");
    const count = n - i;
    if (icannExc!.has(cand) || (allowPrivate && privExc!.has(cand))) {
      // Exception rule always prevails and strips one label from the suffix.
      bestLabels = count - 1;
      isExc = true;
      break;
    }
    if (icannRules!.has(cand) || (allowPrivate && privRules!.has(cand))) {
      if (count > bestLabels) bestLabels = count;
      break;
    }
    if (count > 1) {
      const wild = "*." + labels.slice(i + 1).join(".");
      if (icannRules!.has(wild) || (allowPrivate && privRules!.has(wild))) {
        if (count > bestLabels) bestLabels = count;
        break;
      }
    }
  }

  if (!isExc && bestLabels === 0) {
    // Unknown TLD: per PSL/tldts default rule "*", the last label is the public suffix.
    bestLabels = 1;
  }
  if (bestLabels <= 0) return null;
  return labels.slice(n - bestLabels).join(".");
}

export function getPublicSuffix(input: string, opts?: PslOptions): string | null {
  const allowPrivate = opts?.allowPrivateDomains === true;
  const key = (allowPrivate ? "1:" : "0:") + input;
  const hit = suffixCache.get(key);
  if (hit !== undefined) return hit;

  if (wasmPsl) {
    const res = wasmPsl.getPublicSuffix(input, allowPrivate) ?? null;
    cacheSet(suffixCache, key, res);
    return res;
  }

  const host = normalizeHost(input);
  const res = host ? lookupSuffix(host, allowPrivate) : null;
  if (PSL_ICANN) cacheSet(suffixCache, key, res);
  return res;
}

export function getDomain(input: string, opts?: PslOptions): string | null {
  const allowPrivate = opts?.allowPrivateDomains === true;
  const key = (allowPrivate ? "1:" : "0:") + input;
  const hit = domainCache.get(key);
  if (hit !== undefined) return hit;

  if (wasmPsl) {
    const res = wasmPsl.getDomain(input, allowPrivate) ?? null;
    cacheSet(domainCache, key, res);
    return res;
  }

  const host = normalizeHost(input);
  let res: string | null = null;
  if (host) {
    const suffix = lookupSuffix(host, allowPrivate);
    if (suffix && host !== suffix && host.endsWith("." + suffix)) {
      const prefix = host.slice(0, host.length - suffix.length - 1);
      const lastDot = prefix.lastIndexOf(".");
      const regLabel = lastDot >= 0 ? prefix.slice(lastDot + 1) : prefix;
      if (regLabel) res = regLabel + "." + suffix;
    }
  }
  if (PSL_ICANN) cacheSet(domainCache, key, res);
  return res;
}
