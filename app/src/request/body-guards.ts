import { boundedBody, type BoundedBody } from "../transform";
import { DIAG } from "../diag";
const BODY_STALL_POST_FIRST_MS = 120_000;


export function withBodyStallDeadline(
  resp: Response,
  ms: number,
  traceId: string,
  url: string,
  postFirstMs = BODY_STALL_POST_FIRST_MS,
): Response {
  if (!(ms > 0) || !resp.body) return resp;
  const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) return resp;
  const reader = resp.body.getReader();
  let seenByte = false;
  let cancelled = false;
  let finished = false;
  let lastActivity = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectStall: ((err: Error) => void) | null = null;

  const stopTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const armTimer = (delay: number) => {
    stopTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (finished) return;
      const limit = seenByte ? postFirstMs : ms;
      const idle = Date.now() - lastActivity;
      if (idle >= limit) {
        if (rejectStall) rejectStall(new Error("body stall: no bytes for " + limit + "ms"));
      } else {
        armTimer(limit - idle);
      }
    }, delay);
  };

  const stream = new ReadableStream({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      lastActivity = Date.now();
      if (timer === undefined) armTimer(seenByte ? postFirstMs : ms);
      try {
        chunk = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
          rejectStall = reject;
          reader.read().then(
            (r) => {
              rejectStall = null;
              resolve(r);
            },
            (err) => {
              rejectStall = null;
              reject(err);
            },
          );
        });
      } catch (err) {
        finished = true;
        rejectStall = null;
        stopTimer();

        const stalled = err instanceof Error && err.message.startsWith("body stall: no bytes");
        DIAG.emit({
          traceId,
          requestId: traceId,
          category: "TRANSPORT",
          cause: "proxy",
          severity: "warning",
          stage: "UPSTREAM_RESPONSE",
          message: stalled
            ? "body stall deadline: upstream stopped sending, stream errored for the page"
            : cancelled
              ? "page cancelled the response body (abort or navigation teardown); upstream read then ended (unmask)"
              : "upstream body errored mid-stream (surfaces through the body stall wrapper)",
          technicalReason: String(err),
          url,
        });
        try {
          await reader.cancel();
        } catch {
        }
        try {
          controller.error(err);
        } catch {
        }
        return;
      }

      if (chunk.done) {
        finished = true;
        stopTimer();
        try {
          controller.close();
        } catch {
        }
        return;
      }
      lastActivity = Date.now();
      if (!seenByte) {
        seenByte = true;
        armTimer(postFirstMs);
      }
      try {
        controller.enqueue(chunk.value);
      } catch {
      }
    },
    cancel() {
      cancelled = true;
      finished = true;
      rejectStall = null;
      stopTimer();
      DIAG.emit({
        traceId,
        requestId: traceId,
        category: "TRANSPORT",
        cause: "proxy",
        severity: "info",
        stage: "UPSTREAM_RESPONSE",
        message: "page cancelled the response body (abort or navigation teardown) (unmask)",
        url,
      });
      return reader.cancel();
    },
  });
  return teeKeepRawHeaders(resp, stream);
}

export function teeKeepRawHeaders(resp: Response, body: BodyInit | null): Response {
  const out = new Response(body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
  const raw = (resp as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders;
  if (Array.isArray(raw)) {
    (out as Response & { rawHeaders?: Array<[string, string]> }).rawHeaders = raw;
  }
  return out;
}

const MIDBODY_RETRY_BACKOFF_MS = 500;
const MIDBODY_RETRY_JITTER_MS = 500;

export function midbodyBackoffMsFor(traceId: string): number {
  let h = 0;
  for (let i = 0; i < traceId.length; i++) h = (h * 31 + traceId.charCodeAt(i)) >>> 0;
  return MIDBODY_RETRY_BACKOFF_MS + (h % MIDBODY_RETRY_JITTER_MS);
}

export async function boundedBodyWithMidbodyRetry(
  resp: Response,
  refetch: () => Promise<Response>,
  traceId: string,
  url: string,
  backoffMs: number = midbodyBackoffMsFor(traceId),
): Promise<BoundedBody> {
  try {
    return await boundedBody(resp.body);
  } catch (err) {
    DIAG.emit({
      traceId,
      requestId: traceId,
      category: "TRANSPORT",
      severity: "warning",
      message: "upstream body cut mid-transfer; one bounded retry after backoff",
      technicalReason: String(err),
      url,
    });
    await new Promise<void>((r) => setTimeout(r, backoffMs));
    let second: Response;
    try {
      second = await refetch();
    } catch {
      throw err;
    }
    if (second.status !== resp.status) throw err;
    try {
      return await boundedBody(second.body);
    } catch {
      throw err;
    }
  }
}

const LARGE_BODY_BYTES = 200 * 1024;
const LARGE_BODY_CONCURRENCY = 6;
const LARGE_BODY_WAIT_BUDGET_MS = 6_000;

export function makeLargeBodyGate(
  maxConcurrent: number,
  minBytes: number,
  waitBudgetMs: number,
  sleep: (ms: number) => Promise<void>,
): { acquire(bytes: number | null): Promise<() => void> } {
  let active = 0;
  const waiters: Array<{ alive: boolean; fire: () => void }> = [];
  const settle = (): void => {
    while (active < maxConcurrent) {
      const w = waiters.shift();
      if (!w) return;
      if (!w.alive) continue;
      w.alive = false;
      active++;
      w.fire();
    }
  };
  const ticket = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      settle();
    };
  };
  return {
    async acquire(bytes) {
      if (maxConcurrent < 1 || bytes === null || bytes < minBytes) return () => undefined;
      if (active < maxConcurrent) {
        active++;
        return ticket();
      }
      let taken = false;
      let resolveSlot: () => void = (): void => undefined;
      const entry: { alive: boolean; fire: () => void } = {
        alive: true,
        fire: () => {
          taken = true;
          resolveSlot();
        },
      };
      const slot = new Promise<void>((resolve) => {
        resolveSlot = resolve;
      });
      waiters.push(entry);
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const budgetP =
        sleep === defaultLargeBodySleep
          ? new Promise<void>((resolve) => {
              budgetTimer = setTimeout(resolve, waitBudgetMs);
            })
          : sleep(waitBudgetMs);
      await Promise.race([slot, budgetP]);
      if (budgetTimer !== undefined) clearTimeout(budgetTimer);
      if (!taken) {
        entry.alive = false;
        return () => undefined;
      }
      return ticket();
    },
  };
}

const defaultLargeBodySleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const largeBodyGate = makeLargeBodyGate(
  LARGE_BODY_CONCURRENCY,
  LARGE_BODY_BYTES,
  LARGE_BODY_WAIT_BUDGET_MS,
  defaultLargeBodySleep,
);

export function contentLengthOf(resp: Response): number | null {
  const raw = resp.headers.get("content-length");
  if (!raw) return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

export async function withLargeBodyGate<T>(resp: Response, read: () => Promise<T>): Promise<T> {
  const release = await largeBodyGate.acquire(contentLengthOf(resp));
  try {
    return await read();
  } finally {
    release();
  }
}

