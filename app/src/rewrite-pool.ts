/// <reference lib="webworker" />

import { DIAG } from "./diag";

export const POOL_MAX_WORKERS = 4;
export const POOL_SPAWN_RATIO = 1;
export const POOL_MAX_INFLIGHT = POOL_MAX_WORKERS * POOL_SPAWN_RATIO;
export const POOL_JOB_TIMEOUT_MS = 30000;

export const POOL_MEMORY_BUDGET = 192 * 1024 * 1024;

export const WORKER_WASM_MEM = 32 * 1024 * 1024;

export const POOL_MIN_BYTES = 16 * 1024;
export const POOL_QUEUE_MAX = 64;
const POOL_MAX_BRIDGE_PORTS = 6;
const POOL_BRIDGE_INFLIGHT_PER_PORT = 16;

let activeMaxWorkers = POOL_MAX_WORKERS;
let activeMaxInflight = POOL_MAX_INFLIGHT;
let activeMemoryBudget = POOL_MEMORY_BUDGET;
let activeMaxBridgePorts = POOL_MAX_BRIDGE_PORTS;
let autoTuneEnabled = false;

interface HardwareTuneStats {
  enabled: boolean;
  cores: number;
  deviceMemoryGB: number;
  maxWorkers: number;
  maxBridgePorts: number;
  memoryBudgetBytes: number;
}

export function configureRewritePool(opts: { autoTune?: boolean }): HardwareTuneStats {
  const nav = (globalThis as { navigator?: { hardwareConcurrency?: number; deviceMemory?: number } }).navigator;
  const cores = Math.max(1, Math.floor(Number(nav?.hardwareConcurrency) || 4));
  const memGB = Math.max(2, Number(nav?.deviceMemory) || 4);
  autoTuneEnabled = opts.autoTune === true;
  if (autoTuneEnabled) {
    activeMaxWorkers = Math.min(16, Math.max(POOL_MAX_WORKERS, cores));
    activeMaxBridgePorts = Math.min(16, Math.max(POOL_MAX_BRIDGE_PORTS, cores));
    activeMaxInflight = activeMaxWorkers * POOL_SPAWN_RATIO;
    activeMemoryBudget = Math.min(1024, Math.max(192, Math.floor(memGB * 64))) * 1024 * 1024;
  } else {
    activeMaxWorkers = POOL_MAX_WORKERS;
    activeMaxBridgePorts = POOL_MAX_BRIDGE_PORTS;
    activeMaxInflight = POOL_MAX_INFLIGHT;
    activeMemoryBudget = POOL_MEMORY_BUDGET;
  }
  return {
    enabled: autoTuneEnabled,
    cores,
    deviceMemoryGB: memGB,
    maxWorkers: activeMaxWorkers,
    maxBridgePorts: activeMaxBridgePorts,
    memoryBudgetBytes: activeMemoryBudget,
  };
}

interface PoolJobFlags {
  locationMode: string;
  locationMaxBytes: number;
  frameGlobals: boolean;
  ancestorStrings?: boolean;
  originPinningSkip: boolean;
  literalUnescape: boolean;
  evalRewrite: boolean;
  literalSplitOff: boolean;
  antiframeComputed: boolean;
  literalRewriteOff?: boolean;
  dynamicGlobals?: boolean;
  sentinelGlobals?: boolean;
  metaDest: string | null;
}
interface PoolJob {
  js: string;
  origin: string;
  base: string;
  prefix: string;
  scheme: string;
  key?: string;
  flags: PoolJobFlags;
}
interface PoolResult {
  out: string;
  events: string;
  globalsFailed: number;
}

interface Rec {
  worker: Worker;
  inFlight: number;
  ready: boolean;
  dead: boolean;
}
export interface RewritePortLike {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: any }) => void) | null;
  onmessageerror?: ((ev: any) => void) | null;
  start?: () => void;
  close?: () => void;
}

interface BridgeRec {
  port: RewritePortLike;
  owner?: string;
  inFlight: number;
  ready: boolean;
  dead: boolean;
}

interface Pending {
  rec: Rec | null;
  bridge?: BridgeRec;
  bytes: number;
  js: string;
  resolve: (r: PoolResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let recs: Rec[] = [];
let bridgePorts: BridgeRec[] = [];
interface QueuedJob {
  job: PoolJob;
  resolve: (r: PoolResult | null) => void;
  reject: (e: Error) => void;
}
let jobs = new Map<number, Pending>();
let jobQueue: QueuedJob[] = [];
let inFlight = 0;
let inFlightBytes = 0;
let queuedBytes = 0;
let sharedWasmModP: Promise<WebAssembly.Module | null> | null = null;
let rr = 0;
let bridgeRr = 0;
let nextId = 1;
let nestedWorkerFailed = false;

function dropBridge(rec: BridgeRec, why: string): void {
  if (rec.dead) return;
  rec.dead = true;
  const idx = bridgePorts.indexOf(rec);
  if (idx >= 0) bridgePorts.splice(idx, 1);
  try { rec.port.onmessage = null; } catch {}
  try { rec.port.onmessageerror = null; } catch {}
  try { rec.port.close?.(); } catch {}
  for (const [id, p] of jobs) {
    if (p.bridge !== rec) continue;
    jobs.delete(id);
    clearTimeout(p.timer);
    inFlight--;
    rec.inFlight--;
    inFlightBytes -= p.bytes;
    p.reject(new Error(why));
  }
  drainQueue();
}

export function unregisterRewritePool(owner: string): void {
  if (!owner) return;
  for (const rec of [...bridgePorts]) {
    if (rec.owner === owner) dropBridge(rec, "rewrite bridge owner closed");
  }
}

export function registerRewritePool(port: RewritePortLike, owner?: string): boolean {
  if (bridgePorts.length >= activeMaxBridgePorts) {
    const stale = bridgePorts.find((r) => r.inFlight === 0) ?? bridgePorts[0];
    if (stale) dropBridge(stale, "rewrite bridge evicted");
  }
  const rec: BridgeRec = { port, owner, inFlight: 0, ready: false, dead: false };
  port.onmessage = (ev: { data: any }) => {
    const data = ev?.data;
    if (!data || typeof data !== "object") return;
    if (data.ready !== undefined) {
      rec.ready = data.ready === true;
      if (data.ready === false) dropBridge(rec, "bridge wasm init failed: " + String(data.err ?? "unknown"));
      return;
    }
    if (typeof data.id !== "number") return;
    const p = jobs.get(data.id);
    if (!p || p.bridge !== rec) return;
    jobs.delete(data.id);
    clearTimeout(p.timer);
    inFlight--;
    rec.inFlight--;
    inFlightBytes -= p.bytes;
    if (data.err) p.reject(new Error(String(data.err)));
    else p.resolve({ out: data.unchanged ? p.js : String(data.out ?? ""), events: String(data.events ?? ""), globalsFailed: Number(data.globalsFailed ?? -1) });
    drainQueue();
  };
  port.onmessageerror = () => dropBridge(rec, "rewrite bridge messageerror");
  try { port.start?.(); } catch {}
  bridgePorts.push(rec);
  return true;
}

function acquireBridge(): BridgeRec | null {
  const n = bridgePorts.length;
  if (n === 0) return null;
  if (inFlight >= Math.max(activeMaxInflight, n * POOL_BRIDGE_INFLIGHT_PER_PORT)) return null;
  let bestReady: BridgeRec | null = null;
  let bestAny: BridgeRec | null = null;
  for (let k = 0; k < n; k++) {
    const rec = bridgePorts[(bridgeRr + k) % n];
    if (rec.dead) continue;
    if (bestAny === null || rec.inFlight < bestAny.inFlight) bestAny = rec;
    if (rec.ready && (bestReady === null || rec.inFlight < bestReady.inFlight)) bestReady = rec;
  }
  const best = bestReady ?? bestAny;
  if (best !== null) bridgeRr = (bridgePorts.indexOf(best) + 1) % n;
  return best;
}

export function governorAllows(workers: number, retainedBytes: number): boolean {
  return (workers + 1) * WORKER_WASM_MEM + retainedBytes <= activeMemoryBudget;
}

export function poolStats(): { workers: number; ready: number; inFlight: number; inFlightBytes: number; queued: number } {
  return { workers: recs.length, ready: recs.filter((r) => r.ready && !r.dead).length, inFlight, inFlightBytes, queued: jobQueue.length };
}

let warmedOnce = false;
export function warmRewritePool(target = 1): void {
  if (warmedOnce || bridgePorts.length > 0) return;
  warmedOnce = true;
  const want = Math.max(0, Math.min(target, activeMaxWorkers));
  while (recs.length < want && governorAllows(recs.length, inFlightBytes)) {
    if (!spawnWorker()) break;
  }
}

function spawnWorker(): Rec | null {
  if (nestedWorkerFailed || bridgePorts.length > 0) return null;
  const W = (globalThis as { Worker?: new (url: string, opts?: { type?: string }) => Worker }).Worker;
  if (typeof W !== "function") return null;
  let worker: Worker;
  try {
    worker = new W(new URL("rewrite-worker.js", (self as any).location.href).href, { type: "module" });
  } catch (err) {
    nestedWorkerFailed = true;
    DIAG.emit({ category: "REWRITE", severity: "warning", message: "rewrite worker spawn threw; staying in-SW", technicalReason: String(err) });
    return null;
  }
  const rec: Rec = { worker, inFlight: 0, ready: false, dead: false };
  worker.onmessage = (ev: MessageEvent) => onMsg(rec, ev.data);
  worker.onerror = () => failRec(rec, "worker error event");
  recs.push(rec);
  // Share one compiled WASM module across direct workers.
  if (typeof WebAssembly !== "undefined" && typeof fetch === "function") {
    if (!sharedWasmModP) {
      sharedWasmModP = (async () => {
        try {
          const url = new URL("rewriter_wasm_bg.wasm", (self as any).location.href);
          const resp = await fetch(url);
          if (!resp.ok) return null;
          if (typeof WebAssembly.compileStreaming === "function") {
            try { return await WebAssembly.compileStreaming(resp.clone()); } catch {}
          }
          return await WebAssembly.compile(await resp.arrayBuffer());
        } catch {
          return null;
        }
      })();
    }
    void sharedWasmModP.then((wasmModule) => {
      if (wasmModule && !rec.dead && !rec.ready) {
        try { rec.worker.postMessage({ type: "zl:wasm", wasmModule }); } catch {}
      }
    });
  }
  return rec;
}

function failRec(rec: Rec, why: string): void {
  if (rec.dead) return;
  rec.dead = true;
  DIAG.emit({ category: "REWRITE", severity: "warning", message: "rewrite worker failed; jobs fall back in-SW", technicalReason: why });
  try { rec.worker.terminate(); } catch {  }
  const i = recs.indexOf(rec);
  if (i >= 0) recs.splice(i, 1);
  for (const [id, p] of jobs) {
    if (p.rec !== rec) continue;
    jobs.delete(id);
    clearTimeout(p.timer);
    inFlight--;
    rec.inFlight--;
    inFlightBytes -= p.bytes;
    p.reject(new Error(why));
  }
  drainQueue();
}

function onMsg(rec: Rec, data: any): void {
  if (!data || typeof data !== "object") return;
  if (data.ready !== undefined) {
    rec.ready = data.ready === true;
    if (data.ready === false) failRec(rec, "wasm init failed: " + String(data.err ?? "unknown"));
    return;
  }
  const p = jobs.get(data.id);
  if (!p || p.rec !== rec) return;
  jobs.delete(data.id);
  clearTimeout(p.timer);
  inFlight--;
  rec.inFlight--;
  inFlightBytes -= p.bytes;
  if (data.err) p.reject(new Error(String(data.err)));
  else p.resolve({ out: data.unchanged ? p.js : String(data.out ?? ""), events: String(data.events ?? ""), globalsFailed: Number(data.globalsFailed ?? -1) });
  drainQueue();
}

function acquire(): Rec | null {
  if (inFlight >= activeMaxInflight) return null;
  if ((recs.length === 0 || inFlight >= recs.length * POOL_SPAWN_RATIO) && recs.length < activeMaxWorkers && governorAllows(recs.length, inFlightBytes)) {
    spawnWorker();
  }

  let bestReady: Rec | null = null;
  let bestAny: Rec | null = null;
  for (let k = 0; k < recs.length; k++) {
    const rec = recs[(rr + k) % recs.length];
    if (rec.dead) continue;
    if (bestAny === null || rec.inFlight < bestAny.inFlight) bestAny = rec;
    if (rec.ready && (bestReady === null || rec.inFlight < bestReady.inFlight)) bestReady = rec;
  }
  const best = bestReady ?? bestAny;
  if (best !== null && recs.length > 0) rr = (recs.indexOf(best) + 1) % recs.length;
  return best;
}

function dispatchImmediate(job: PoolJob, resolve: (r: PoolResult | null) => void, reject: (e: Error) => void): boolean {
  if (bridgePorts.length > 0) {
    const bp = acquireBridge();
    if (!bp) return false;
    const id = nextId++;
    inFlight++;
    bp.inFlight++;
    inFlightBytes += job.js.length;
    const timer = setTimeout(() => { dropBridge(bp, "rewrite bridge timeout"); drainQueue(); }, POOL_JOB_TIMEOUT_MS);
    jobs.set(id, { rec: null, bridge: bp, bytes: job.js.length, js: job.js, resolve: resolve as (r: PoolResult) => void, reject, timer });
    try {
      bp.port.postMessage({ id, js: job.js, origin: job.origin, base: job.base, prefix: job.prefix, scheme: job.scheme, key: job.key, flags: job.flags });
    } catch (err) {
      clearTimeout(timer);
      jobs.delete(id);
      inFlight--;
      bp.inFlight--;
      inFlightBytes -= job.js.length;
      dropBridge(bp, "rewrite bridge post failed");
      reject(err instanceof Error ? err : new Error(String(err)));
      drainQueue();
    }
    return true;
  }
  const rec = acquire();
  if (rec === null) return false;
  const id = nextId++;
  inFlight++;
  rec.inFlight++;
  inFlightBytes += job.js.length;
  const timer = setTimeout(() => { failRec(rec, "rewrite job timeout"); drainQueue(); }, POOL_JOB_TIMEOUT_MS);
  jobs.set(id, { rec, bytes: job.js.length, js: job.js, resolve: resolve as (r: PoolResult) => void, reject, timer });
  try {
    rec.worker.postMessage({ id, js: job.js, origin: job.origin, base: job.base, prefix: job.prefix, scheme: job.scheme, key: job.key, flags: job.flags });
  } catch (err) {
    clearTimeout(timer);
    jobs.delete(id);
    inFlight--;
    rec.inFlight--;
    inFlightBytes -= job.js.length;
    reject(err instanceof Error ? err : new Error(String(err)));
    drainQueue();
  }
  return true;
}

function drainQueue(): void {
  while (jobQueue.length > 0) {
    const next = jobQueue[0]!;
    if (!dispatchImmediate(next.job, next.resolve, next.reject)) break;
    jobQueue.shift();
    queuedBytes = Math.max(0, queuedBytes - next.job.js.length);
  }
}

export function poolRewrite(job: PoolJob): Promise<PoolResult | null> {
  return new Promise<PoolResult | null>((resolve, reject) => {
    if (dispatchImmediate(job, resolve, reject)) return;
    // Queue when workers are busy and within memory budget.
    if (
      (recs.length > 0 || bridgePorts.length > 0) &&
      jobQueue.length < POOL_QUEUE_MAX &&
      inFlightBytes + queuedBytes + job.js.length <= activeMemoryBudget
    ) {
      jobQueue.push({ job, resolve, reject });
      queuedBytes += job.js.length;
      return;
    }
    resolve(null);
  });
}

export function resetPoolForTests(): void {
  for (const rec of recs) {
    try { rec.worker.terminate(); } catch {  }
  }
  recs = [];
  for (const bp of bridgePorts) {
    try { bp.port.onmessage = null; } catch {}
    try { bp.port.onmessageerror = null; } catch {}
    try { bp.port.close?.(); } catch {}
  }
  bridgePorts = [];
  for (const [, p] of jobs) clearTimeout(p.timer);
  jobs = new Map();
  jobQueue = [];
  inFlight = 0;
  inFlightBytes = 0;
  queuedBytes = 0;
  sharedWasmModP = null;
  rr = 0;
  bridgeRr = 0;
  nestedWorkerFailed = false;
  warmedOnce = false;
  configureRewritePool({ autoTune: false });
}
