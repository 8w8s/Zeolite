/// <reference lib="webworker" />

import * as rewriterWasm from "./rewriter_wasm/rewriter_wasm.js";
import { fetchWithPrecache } from "./engine-precache";

interface JobFlags {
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
interface Job {
  id: number;
  js: string;
  origin: string;
  base: string;
  prefix: string;
  scheme: string;
  key?: string;
  flags: JobFlags;
}

interface RewriterMod {
  JsRewriter: new (origin: string, base: string, prefix: string, scheme: string, key?: string) => any;
  rewriteJsBody(js: string, origin: string, base: string, prefix: string, scheme: string, key?: string): string;
  setImportMetaDest?(dest: string | null): void;
  rewriteGlobalsSentinel?(js: string): string;
  rewriteGlobalsDynamic?(js: string, frame: boolean, sentinel: boolean): string;
  globalsStats?(): string;
  default(path?: unknown): Promise<unknown>;
}

let modP: Promise<RewriterMod> | null = null;
function ensureMod(wasmModule?: WebAssembly.Module): Promise<RewriterMod> {
  if (!modP) {
    modP = (async () => {
      try {
        const mod = rewriterWasm as unknown as RewriterMod;
        if (typeof mod.default === "function") {
          if (wasmModule instanceof WebAssembly.Module) {
            await mod.default({ module_or_path: wasmModule });
          } else {
            await mod.default({ module_or_path: await fetchWithPrecache(new URL("rewriter_wasm_bg.wasm", (self as any).location.href)) });
          }
        }
        return mod;
      } catch (e) {
        modP = null;
        throw e;
      }
    })();
  }
  return modP;
}

type PostFn = (msg: unknown) => void;
const directPost: PostFn = (msg: unknown) => (self as any).postMessage(msg);

async function run(job: Job, post: PostFn): Promise<void> {
  try {
    const mod = await ensureMod();
    const f = job.flags;
    const rw = new mod.JsRewriter(job.origin, job.base, job.prefix, job.scheme, job.key);
    const armMeta = typeof mod.setImportMetaDest === "function";
    if (armMeta) mod.setImportMetaDest!(f.metaDest);
    let out: string;
    let events = "";
    let globalsFailed = -1;
    try {

      const hasPolicy = typeof rw.set_location_policy === "function" && typeof rw.rewrite_script === "function";
      if (hasPolicy) {
        rw.set_location_policy(f.locationMode, f.locationMaxBytes);
        if (f.frameGlobals) rw.set_frame_globals?.(true);
        if (f.ancestorStrings) rw.set_ancestor_strings?.(true);
        if (f.originPinningSkip) rw.set_origin_pinning_skip?.(false);
        if (f.literalUnescape) rw.set_literal_unescape?.(true);
        if (f.evalRewrite) rw.set_eval_rewrite?.(true);
        if (f.literalSplitOff) rw.set_literal_split?.(false);
        if (f.literalRewriteOff) rw.set_literal_rewrite?.(false);
        if (f.antiframeComputed) rw.set_antiframe_computed?.(true);
        out = rw.rewrite_script(job.js);
        events = typeof rw.take_location_events === "function" ? String(rw.take_location_events() ?? "") : "";
      } else if (f.locationMode !== "legacy") {
        out = job.js;
      } else {
        out = mod.rewriteJsBody(job.js, job.origin, job.base, job.prefix, job.scheme, job.key);
        if (typeof mod.globalsStats === "function") {
          try { globalsFailed = Number(mod.globalsStats().split(",")[1]); } catch { globalsFailed = -1; }
        }
      }
    } finally {
      if (armMeta) mod.setImportMetaDest!(null);
      rw.free?.();
    }
    if (f.dynamicGlobals && typeof mod.rewriteGlobalsDynamic === "function") {
      try { out = mod.rewriteGlobalsDynamic(out, f.frameGlobals, !!f.sentinelGlobals); } catch {}
    } else if (f.sentinelGlobals && typeof mod.rewriteGlobalsSentinel === "function") {
      try { out = mod.rewriteGlobalsSentinel(out); } catch {}
    }
    if (out === job.js) post({ id: job.id, unchanged: true, events, globalsFailed });
    else post({ id: job.id, out, events, globalsFailed });
  } catch (err) {
    post({ id: job.id, err: String(err) });
  }
}

function handleJob(data: unknown, post: PostFn): void {
  const job = data as Job;
  if (!job || typeof job.id !== "number") return;
  void run(job, post);
}

let portMode = false;
let resolveModuleWait: ((m?: WebAssembly.Module) => void) | null = null;

function initPortMod(post: PostFn, wasmModule?: WebAssembly.Module): void {
  ensureMod(wasmModule).then(
    () => post({ ready: true }),
    (err) => post({ ready: false, err: String(err) }),
  );
}

(self as any).onmessage = (ev: MessageEvent) => {
  const d = ev.data as { type?: string; waitForModule?: boolean; wasmModule?: WebAssembly.Module } | null;
  if (d && d.type === "zl:port") {
    portMode = true;
    const port = ev.ports[0];
    if (!port) return;
    const portPost: PostFn = (msg) => port.postMessage(msg);
    port.onmessage = (pev: MessageEvent) => handleJob(pev.data, portPost);
    port.start?.();
    if (d.waitForModule && !d.wasmModule && !modP) {
      const waitP = new Promise<WebAssembly.Module | undefined>((resolve) => {
        const timer = setTimeout(() => {
          if (resolveModuleWait) {
            const fn = resolveModuleWait;
            resolveModuleWait = null;
            fn(undefined);
          }
        }, 2000);
        resolveModuleWait = (m) => {
          clearTimeout(timer);
          resolve(m);
        };
      });
      modP = waitP.then(async (wasmModule) => {
        const mod = rewriterWasm as unknown as RewriterMod;
        if (typeof mod.default === "function") {
          if (wasmModule instanceof WebAssembly.Module) {
            await mod.default({ module_or_path: wasmModule });
          } else {
            await mod.default({ module_or_path: await fetchWithPrecache(new URL("rewriter_wasm_bg.wasm", (self as any).location.href)) });
          }
        }
        return mod;
      });
      modP.then(
        () => portPost({ ready: true }),
        (err) => portPost({ ready: false, err: String(err) }),
      );
      return;
    }
    initPortMod(portPost, d.wasmModule);
    return;
  }
  if (d && d.type === "zl:wasm") {
    if (resolveModuleWait) {
      const fn = resolveModuleWait;
      resolveModuleWait = null;
      fn(d.wasmModule);
    } else if (!modP && d.wasmModule instanceof WebAssembly.Module) {
      ensureMod(d.wasmModule).then(
        () => directPost({ ready: true }),
        (err) => directPost({ ready: false, err: String(err) }),
      );
    }
    return;
  }
  handleJob(ev.data, directPost);
};

// Direct-worker mode initializes eagerly only if no port handshake arrives on the first turn.
queueMicrotask(() => {
  if (portMode) return;
  ensureMod().then(
    () => directPost({ ready: true }),
    (err) => directPost({ ready: false, err: String(err) }),
  );
});
