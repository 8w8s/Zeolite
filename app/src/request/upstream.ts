import { altConfigured, altWispFetch, canReplayAfterFailure, wispTransport, type DispatchPriority } from "../transport";
import { relayAvailable, relayFetch, requestRelayReRegister } from "../relayfetch";
import { DIAG } from "../diag";
import { spoolBody, spoolFromReader, SpoolUnavailableError, type SpoolHandle } from "../bodyspool";
import { replayBodyCapBytes, spoolUploadsEnabled } from "../swstate";
import { loadPolicy, transportMatch, type CompiledPolicy } from "../policy";
import type { ResourceType } from "../rules";
import type { FlatFetch } from "../assetbases";
import { relayRecord, wispRecord } from "../transit";
import { traceDecision } from "../tracing";
import { teeKeepRawHeaders } from "./body-guards";

const RELAY_RE_REGISTER_MS = 3_000;

let replayCapTripCount = 0;
export function replayCapTrips(): number {
  return replayCapTripCount;
}

export async function replayableInit(
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  opts: {
    relayPossible?: boolean;
    relayFilePossible?: boolean;
    hopReplay?: boolean;
    spoolAuthorized?: boolean;
    traceId?: string;
  } = {},
): Promise<{ method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal; spool?: SpoolHandle }> {
  const body = init.body;
  if (body == null || typeof (body as ReadableStream).getReader !== "function") return init;

  const hopSpoolable = opts.spoolAuthorized === true && opts.hopReplay === true;
  const relaySpoolable = opts.spoolAuthorized === true && opts.relayFilePossible === true;
  const trySpool = async (eligible: boolean): Promise<SpoolHandle | null> => {
    if (!eligible) return null;
    try {
      return await spoolBody(body as ReadableStream<Uint8Array>);
    } catch (err) {
      if (err instanceof SpoolUnavailableError) {

        DIAG.emit({
          category: "TRANSPORT",
          severity: "warning",
          message: "replay spool unavailable; keeping the documented one-shot streaming for this body",
        });
        return null;
      }

      throw err;
    }
  };
  const clRaw = init.headers?.get("content-length") ?? "";
  if (/^\d+$/.test(clRaw)) {
    if (Number(clRaw) > replayBodyCapBytes()) {
      
      const spool = await trySpool(hopSpoolable || relaySpoolable);
      if (spool) {

        init.headers.set("content-length", String(spool.bytes));
        return { ...init, body: spool.file, spool };
      }

      replayCapTripCount++;
      DIAG.emit({
        category: "TRANSPORT",
        severity: "info",
        message: "announced body over the replay cap: streaming one-shot, no transport retry for this request",
      });
      return init;
    }
  } else if (!opts.relayPossible && !opts.hopReplay) {
    return init;
  }

  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > replayBodyCapBytes()) {
      
      if (hopSpoolable || relaySpoolable) {
        try {
          const spool = await spoolFromReader(reader, { prefix: [...parts, value] });
          init.headers?.set("content-length", String(spool.bytes));
          return { ...init, body: spool.file, spool };
        } catch (err) {
          if (!(err instanceof SpoolUnavailableError)) throw err;
        }
      }
      replayCapTripCount++;
      DIAG.emit({
        category: "TRANSPORT",
        severity: "warning",
        message: "request body exceeds the replay buffer cap; serving the honest error strand",
      });
      try {
        await reader.cancel();
      } catch {
      }
      throw new Error("zeolite: request body exceeds the replay buffer cap");
    }
    parts.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    buf.set(part, off);
    off += part.byteLength;
  }

  init.headers?.set("content-length", String(total));
  if (opts.traceId) {
    DIAG.emit({
      category: "TRANSPORT",
      severity: "info",
      message: "stream body buffered in memory: " + total + " bytes, content-length set",
      traceId: opts.traceId,
    });
  }
  return { ...init, body: buf.buffer };
}

export function singleFlightKey(
  method: string,
  dest: string,
  headers: Headers,
  body: unknown,
): string | null {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return null;
  if (body != null) return null;
  return JSON.stringify([
    m,
    dest,
    headers.get("cookie") ?? "",
    headers.get("authorization") ?? "",
    headers.get("accept") ?? "",
    headers.get("range") ?? "",
  ]);
}

export function makeSingleFlight() {
  interface Entry {
    done: Promise<Response[]>;
    count: number;
    aborted: number;
    ctl: AbortController;
  }
  const inflight = new Map<string, Entry>();
  return async function coalesce(
    key: string | null,
    signal: AbortSignal | undefined,
    run: (sig: AbortSignal) => Promise<Response>,
  ): Promise<Response> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("request aborted", "AbortError");
    }
    if (key === null) return run(signal ?? new AbortController().signal);
    let entry = inflight.get(key);
    if (!entry) {
      const ctl = new AbortController();
      const created: Entry = { done: null as unknown as Promise<Response[]>, count: 0, aborted: 0, ctl };
      created.done = run(ctl.signal).then((resp) => {
        const mk = (body: ReadableStream<Uint8Array> | null): Response => teeKeepRawHeaders(resp, body);
        const n = created.count;
        const out: Response[] = [];
        let master = resp.body;
        for (let i = 0; i < n; i++) {
          if (!master) {
            out.push(mk(null));
          } else if (i === n - 1) {
            out.push(mk(master));
          } else {
            const [mine, rest] = master.tee();
            out.push(mk(mine));
            master = rest;
          }
        }
        return out;
      });
      entry = created;
      inflight.set(key, entry);

      void entry.done.then(
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
      );
    }
    const e = entry;
    const myIndex = e.count++;

    const onAbort = () => {
      e.aborted++;
      if (e.aborted >= e.count) e.ctl.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    return e.done.then(
      (resps) => {
        cleanup();
        if (signal?.aborted) throw signal.reason ?? new DOMException("request aborted", "AbortError");
        return resps[myIndex];
      },
      (err) => {
        cleanup();
        throw err;
      },
    );
  };
}

const upstreamSingleFlight = makeSingleFlight();

export async function upstreamFetch(
  dest: string,
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  policy: CompiledPolicy,
  rtype: ResourceType,
  traceId: string,

  isolated = false,
): Promise<Response> {
  if (init.signal?.aborted) {
    throw init.signal.reason ?? new DOMException("request aborted", "AbortError");
  }

  if (!isolated) {
    const sfKey = singleFlightKey(init.method, dest, init.headers, init.body);
    if (sfKey !== null) {
      return upstreamSingleFlight(sfKey, init.signal, (sig) =>
        upstreamFetchDirect(dest, { ...init, signal: sig }, policy, rtype, traceId, isolated),
      );
    }
  }
  return upstreamFetchDirect(dest, init, policy, rtype, traceId, isolated);
}

export async function upstreamFetchDirect(
  dest: string,
  init: { method: string; headers: Headers; body?: BodyInit | null; signal?: AbortSignal },
  policy: CompiledPolicy,
  rtype: ResourceType,
  traceId: string,
  isolated = false,
): Promise<Response> {
  if (init.signal?.aborted) {
    throw init.signal.reason ?? new DOMException("request aborted", "AbortError");
  }

  const rule = transportMatch(policy, dest, rtype);

  if (rule && rule.route === "relay" && !relayAvailable()) {
    await requestRelayReRegister(RELAY_RE_REGISTER_MS, traceId, dest);
  }
  const relayPossible = !!rule && rule.route === "relay" && relayAvailable();

  const wispPossible = !!rule && rule.route === "wisp" && altConfigured();

  init = await replayableInit(init, {
    relayPossible: relayPossible || wispPossible,
    relayFilePossible: relayPossible,
    spoolAuthorized: spoolUploadsEnabled(),
  });

  const reqSpool = (init as { spool?: SpoolHandle }).spool;
  try {
    if (rule && rule.route === "relay") {
      const rr = await relayFetch(dest, init, traceId);
      if (rr) {
        traceDecision({ subsystem: "policy", rule: rule.id, original: dest, result: "relay", resource: rtype, traceId });
        relayRecord();
        return rr;
      }
      DIAG.emit({
        traceId,
        requestId: traceId,
        category: "TRANSPORT",
        cause: "proxy",
        severity: "warning",
        stage: "UPSTREAM_REQUEST",
        message: 'policy route "relay" without an embedder channel: fetch falls back to the wisp transport',
        url: dest,
      });
    }

    if (rule && rule.route === "wisp") {
      if (!wispPossible) {
        DIAG.emit({
          traceId,
          requestId: traceId,
          category: "TRANSPORT",
          cause: "proxy",
          severity: "warning",
          stage: "UPSTREAM_REQUEST",
          message: 'policy route "wisp" without an announced public endpoint: fetch falls back to the default transport',
          url: dest,
        });
      } else {
        try {
          const wr = await altWispFetch(dest, init, traceId);
          traceDecision({ subsystem: "policy", rule: rule.id, original: dest, result: "wisp", resource: rtype, traceId });
          wispRecord();
          return wr;
        } catch (err) {

          if (
            init.signal?.aborted ||
            (err instanceof Error && err.name === "AbortError") ||
            !canReplayAfterFailure(init, err)
          ) {
            DIAG.emit({
              traceId, requestId: traceId, category: "TRANSPORT", cause: "proxy",
              severity: "warning", stage: "UPSTREAM_REQUEST", url: dest,
              message: 'policy route "wisp" failed: fallback refused because delivery is unknown, the body is one-shot, or the caller cancelled',
              technicalReason: String(err),
            });
            throw err;
          }
          DIAG.emit({
            traceId,
            requestId: traceId,
            category: "TRANSPORT",
            cause: "proxy",
            severity: "warning",
            stage: "UPSTREAM_REQUEST",
            message: 'policy route "wisp" fetch failed: falling back to the default transport',
            technicalReason: String(err),
            url: dest,
          });
        }
      }
    }

    const priority: "high" | "normal" =
      rtype === "document" || rtype === "script" || rtype === "style" ? "high" : "normal";
    return wispTransport.fetch(dest, init, traceId, { isolated, priority });
  } finally {
    if (reqSpool) void reqSpool.release().catch(() => {});
  }
}

export function recoveryUpstream(
  policy: CompiledPolicy,
  rtype: ResourceType,
  traceId: string,
): FlatFetch {
  return (u, init) => upstreamFetch(u, init, policy, rtype, traceId);
}

export function ghosteryListFetch(dest: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  return loadPolicy().then((policy) =>
    upstreamFetch(dest, { method, headers }, policy, "fetch", DIAG.trace(), true),
  );
}

