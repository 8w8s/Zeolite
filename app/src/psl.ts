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

function cacheSet(map: Map<string, string | null>, key: string, val: string | null): void {
  if (map.size >= CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

export function getPublicSuffix(input: string, opts?: PslOptions): string | null {
  const allowPrivate = opts?.allowPrivateDomains === true;
  const key = (allowPrivate ? "1:" : "0:") + input;
  const hit = suffixCache.get(key);
  if (hit !== undefined) return hit;
  if (!wasmPsl) return null;
  const res = wasmPsl.getPublicSuffix(input, allowPrivate) ?? null;
  cacheSet(suffixCache, key, res);
  return res;
}

export function getDomain(input: string, opts?: PslOptions): string | null {
  const allowPrivate = opts?.allowPrivateDomains === true;
  const key = (allowPrivate ? "1:" : "0:") + input;
  const hit = domainCache.get(key);
  if (hit !== undefined) return hit;
  if (!wasmPsl) return null;
  const res = wasmPsl.getDomain(input, allowPrivate) ?? null;
  cacheSet(domainCache, key, res);
  return res;
}
