import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MiB = 1024 * 1024;

class FakeWorker {
  static instances: FakeWorker[] = [];
  static autoReady = true;
  static autoAnswer = true;
  onmessage: ((ev: { data: any }) => void) | null = null;
  onerror: ((ev?: any) => void) | null = null;
  posted: any[] = [];
  terminated = false;
  constructor(public url: string, public opts?: any) {
    FakeWorker.instances.push(this);
    queueMicrotask(() => {
      if (FakeWorker.autoReady) this.onmessage?.({ data: { ready: true } });
    });
  }
  postMessage(msg: any): void {
    this.posted.push(msg);
    if (!FakeWorker.autoAnswer) return;
    queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, out: "R" + msg.js.length, events: "", globalsFailed: -1 } }));
  }
  terminate(): void {
    this.terminated = true;
  }
  fail(): void {
    this.onerror?.();
  }
  answer(id: number, data: any): void {
    this.onmessage?.({ data: { id, ...data } });
  }
}

const job = (n = 1) => ({
  js: "x".repeat(n),
  origin: "https://engine.example",
  base: "https://site.example/app.js",
  prefix: "/j/",
  scheme: "b64u",
  key: undefined,
  flags: {
    locationMode: "legacy",
    locationMaxBytes: 2097152,
    frameGlobals: false,
    originPinningSkip: false,
    literalUnescape: false,
    evalRewrite: false,
    literalSplitOff: false,
    antiframeComputed: false,
    metaDest: null,
  },
});

import {
  governorAllows,
  poolRewrite,
  registerRewritePool,
  unregisterRewritePool,
  poolStats,
  resetPoolForTests,
  POOL_JOB_TIMEOUT_MS,
  POOL_MAX_INFLIGHT,
  POOL_MAX_WORKERS,
  POOL_MEMORY_BUDGET,
  POOL_SPAWN_RATIO,
  WORKER_WASM_MEM,
} from "../rewrite-pool";

beforeEach(() => {
  FakeWorker.instances = [];
  FakeWorker.autoReady = true;
  FakeWorker.autoAnswer = true;
  resetPoolForTests();
  vi.stubGlobal("self", { location: { origin: "https://engine.example", href: "https://engine.example/sw.js" } });
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetPoolForTests();
});

const settle = async (ps: Promise<unknown>[]) => {
  for (const wk of FakeWorker.instances) {
    for (const m of wk.posted) wk.answer(m.id, { out: "R" + m.js.length, events: "", globalsFailed: -1 });
  }
  return Promise.allSettled(ps);
};

describe("pool sizing and governor", () => {
  it("spawns one worker per ratio of in-flight rewrites, capped at POOL_MAX_WORKERS", async () => {
    FakeWorker.autoAnswer = false;
    const ps: Promise<unknown>[] = [];
    for (let i = 0; i < POOL_MAX_INFLIGHT + 1; i++) ps.push(poolRewrite(job(100)));
    expect(FakeWorker.instances.length).toBe(POOL_MAX_WORKERS);

    for (const wk of FakeWorker.instances) expect(wk.posted.length).toBe(POOL_SPAWN_RATIO);

    expect(poolStats().queued).toBe(1);
    const first = FakeWorker.instances[0]!;
    first.answer(first.posted[0].id, { out: "R100", events: "", globalsFailed: -1 });
    expect(poolStats().queued).toBe(0);
    const settled = await settle(ps);
    for (const s of settled) expect(s.status).toBe("fulfilled");
    expect(poolStats().inFlight).toBe(0);
  });

  it("the governor budgets worker wasm allowances plus retained bytes", () => {
    expect(governorAllows(0, 0)).toBe(true);
    expect(governorAllows(POOL_MAX_WORKERS - 1, 0)).toBe(true);
    const room = POOL_MEMORY_BUDGET - POOL_MAX_WORKERS * WORKER_WASM_MEM;
    expect(governorAllows(POOL_MAX_WORKERS - 1, room)).toBe(true);
    expect(governorAllows(POOL_MAX_WORKERS - 1, room + 1)).toBe(false);
  });

  it("the governor refuses a fourth worker when in-flight bodies eat the budget", async () => {
    FakeWorker.autoAnswer = false;
    const ps: Promise<unknown>[] = [];

    for (let i = 0; i < POOL_MAX_INFLIGHT; i++) ps.push(poolRewrite(job(5 * MiB)));
    expect(FakeWorker.instances.length).toBe(POOL_MAX_WORKERS - 1);
    await settle(ps);
  });
});

describe("pool fail-open", () => {
  it("resolves null when no Worker constructor exists", async () => {
    vi.stubGlobal("Worker", undefined);
    await expect(poolRewrite(job())).resolves.toBeNull();
  });

  it("resolves null when the spawn throws", async () => {
    vi.stubGlobal("Worker", class {
      constructor() {
        throw new Error("nope");
      }
    });
    await expect(poolRewrite(job())).resolves.toBeNull();
  });

  it("a job error rejects that job but keeps the worker", async () => {
    FakeWorker.autoAnswer = false;
    const p = poolRewrite(job());
    const wk = FakeWorker.instances[0];
    wk.answer(wk.posted[0].id, { err: "boom" });
    await expect(p).rejects.toThrow("boom");
    expect(wk.terminated).toBe(false);
    expect(poolStats().workers).toBe(1);
    FakeWorker.autoAnswer = true;
    await expect(poolRewrite(job(7))).resolves.toEqual({ out: "R7", events: "", globalsFailed: -1 });
  });

  it("a worker error terminates it, rejects its jobs, and the next call respawns", async () => {
    FakeWorker.autoAnswer = false;
    const p = poolRewrite(job());
    const wk = FakeWorker.instances[0];
    wk.fail();
    await expect(p).rejects.toThrow("worker error event");
    expect(wk.terminated).toBe(true);
    expect(poolStats().workers).toBe(0);
    FakeWorker.autoAnswer = true;
    await expect(poolRewrite(job(3))).resolves.toEqual({ out: "R3", events: "", globalsFailed: -1 });
    expect(FakeWorker.instances.length).toBe(2);
  });

  it("a job timeout terminates the worker and rejects", async () => {
    vi.useFakeTimers();
    try {
      FakeWorker.autoAnswer = false;
      const p = poolRewrite(job());
      const settled = p.then(() => "ok", (e: Error) => String(e));
      vi.advanceTimersByTime(POOL_JOB_TIMEOUT_MS + 1);
      await expect(settled).resolves.toMatch(/timeout/);
      expect(FakeWorker.instances[0].terminated).toBe(true);
      expect(poolStats().workers).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pooled rewrites complete with payloads intact", () => {
  it("N concurrent jobs each get their own body back and the job fields ride along", async () => {
    const sizes = [1, 2, 3, 5, 8, 13, 21, 34];
    const ps = sizes.map((n) => poolRewrite(job(n * 1000)));
    const rs = await Promise.all(ps);
    expect(rs.map((r) => (r ? r.out : ""))).toEqual(sizes.map((n) => "R" + n * 1000));
    const allPosted = FakeWorker.instances.flatMap((wk) => wk.posted);
    expect(allPosted.length).toBe(sizes.length);
    for (const m of allPosted) {
      expect(m.origin).toBe("https://engine.example");
      expect(m.base).toBe("https://site.example/app.js");
      expect(m.prefix).toBe("/j/");
      expect(m.scheme).toBe("b64u");
      expect(m.flags.locationMode).toBe("legacy");
    }
    expect(poolStats().inFlight).toBe(0);
    expect(poolStats().inFlightBytes).toBe(0);
  });
});

describe("shell bridge rewrite pool (Chromium SW without Worker)", () => {
  it("dispatches parallel jobs over a registered MessagePort when Worker is unavailable", async () => {
    vi.stubGlobal("Worker", undefined);
    const posted: any[] = [];
    const port = {
      onmessage: null as ((ev: { data: any }) => void) | null,
      postMessage(msg: any) {
        posted.push(msg);
        queueMicrotask(() => port.onmessage?.({ data: { id: msg.id, out: "B" + msg.js.length, events: "", globalsFailed: -1 } }));
      },
      close() {},
    };
    registerRewritePool(port);
    const results = await Promise.all([poolRewrite(job(10)), poolRewrite(job(20)), poolRewrite(job(30))]);
    expect(posted.length).toBe(3);
    expect(results.map((r) => r?.out)).toEqual(["B10", "B20", "B30"]);
  });

  it("rejects on bridge error so caller falls back in-SW", async () => {
    vi.stubGlobal("Worker", undefined);
    const port = {
      onmessage: null as ((ev: { data: any }) => void) | null,
      postMessage(msg: any) {
        queueMicrotask(() => port.onmessage?.({ data: { id: msg.id, err: "worker load failed" } }));
      },
      close() {},
    };
    registerRewritePool(port);
    await expect(poolRewrite(job(5))).rejects.toThrow("worker load failed");
  });

  it("load-balances across multiple registered bridge ports and ignores extra ports past cap", async () => {
    vi.stubGlobal("Worker", undefined);
    const makePort = (tag: string) => {
      const posted: any[] = [];
      const port = {
        posted,
        onmessage: null as ((ev: { data: any }) => void) | null,
        onmessageerror: null as ((ev: any) => void) | null,
        started: false,
        closed: false,
        start() { this.started = true; },
        close() { this.closed = true; },
        postMessage(msg: any) {
          posted.push(msg);
          queueMicrotask(() => port.onmessage?.({ data: { id: msg.id, out: tag + msg.js.length, events: "", globalsFailed: -1 } }));
        },
      };
      return port;
    };
    const p1 = makePort("A");
    const p2 = makePort("B");
    expect(registerRewritePool(p1)).toBe(true);
    expect(registerRewritePool(p2)).toBe(true);
    expect(p1.started && p2.started).toBe(true);
    p1.onmessage?.({ data: { ready: true } });
    p2.onmessage?.({ data: { ready: true } });
    const rs = await Promise.all([poolRewrite(job(1)), poolRewrite(job(2)), poolRewrite(job(3)), poolRewrite(job(4))]);
    expect(rs.map((r) => r?.out)).toEqual(["A1", "B2", "A3", "B4"]);
    expect(p1.posted.length).toBe(2);
    expect(p2.posted.length).toBe(2);

    // Evicts oldest idle port when registering beyond the 6-port cap.
    for (let i = 2; i < 6; i++) expect(registerRewritePool(makePort("X"), "tab-old")).toBe(true);
    const extra = makePort("Z");
    expect(registerRewritePool(extra, "tab-new")).toBe(true);
    expect(p1.closed).toBe(true);
    expect(extra.closed).toBe(false);

    // Unregistering an owner closes its ports so dead tabs never stall the pool.
    unregisterRewritePool("tab-new");
    expect(extra.closed).toBe(true);
  });
});
