import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vorigin from "../bootstrap/vorigin";

interface MockPort {
  onmessage: ((ev: { data: unknown }) => void) | null;
  closed: boolean;
  close: () => void;
}

class FakeMessageChannel {
  port1: MockPort;
  port2: MockPort;
  constructor() {
    this.port1 = { onmessage: null, closed: false, close() { this.closed = true; } };
    this.port2 = { onmessage: null, closed: false, close() { this.closed = true; } };
  }
}

describe("bounded Turnstile frame virtual-origin wait", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("MessageChannel", FakeMessageChannel);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retries once on timeout and recovers cleanly when retry replies", () => {
    const req = (vorigin as unknown as {
      requestVirtualOrigin?: (
        ctl: { postMessage: (msg: unknown, transfer?: unknown[]) => void },
        href: string,
        onDone: (vo: string | null, meta: { timedOut: boolean; retries: number }) => void,
        timeoutMs?: number,
      ) => boolean;
    }).requestVirtualOrigin;
    expect(typeof req).toBe("function");

    const calls: Array<{ msg: unknown; port1?: MockPort }> = [];
    const ports: FakeMessageChannel[] = [];
    vi.stubGlobal("MessageChannel", class extends FakeMessageChannel {
      constructor() {
        super();
        ports.push(this);
      }
    });

    const ctl = {
      postMessage: (msg: unknown) => {
        calls.push({ msg, port1: ports[ports.length - 1]?.port1 });
      },
    };
    const results: Array<{ vo: string | null; meta: { timedOut: boolean; retries: number } }> = [];
    const ok = req!(ctl, "https://w.example.org/cdn-cgi/challenge-platform/h/g", (vo, meta) => {
      results.push({ vo, meta });
    }, 1000);

    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(0);

    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(2);
    expect(ports[0]!.port1.closed).toBe(true);
    expect(ports[0]!.port1.onmessage).toBeNull();

    ports[1]!.port1.onmessage?.({ data: { vo: "https://challenges.cloudflare.com" } });
    expect(results).toEqual([
      { vo: "https://challenges.cloudflare.com", meta: { timedOut: false, retries: 1 } },
    ]);
    expect(ports[1]!.port1.closed).toBe(true);
    expect(ports[1]!.port1.onmessage).toBeNull();

    vi.advanceTimersByTime(60_000);
    expect(calls).toHaveLength(2);
    expect(results).toHaveLength(1);
  });

  it("clears state and stops after one retry when both attempts time out", () => {
    const req = (vorigin as unknown as {
      requestVirtualOrigin?: (
        ctl: { postMessage: (msg: unknown, transfer?: unknown[]) => void },
        href: string,
        onDone: (vo: string | null, meta: { timedOut: boolean; retries: number }) => void,
        timeoutMs?: number,
      ) => boolean;
    }).requestVirtualOrigin;
    expect(typeof req).toBe("function");

    const ports: FakeMessageChannel[] = [];
    vi.stubGlobal("MessageChannel", class extends FakeMessageChannel {
      constructor() {
        super();
        ports.push(this);
      }
    });

    let posts = 0;
    const ctl = { postMessage: () => { posts++; } };
    const results: Array<{ vo: string | null; meta: { timedOut: boolean; retries: number } }> = [];
    req!(ctl, "https://w.example.org/cdn-cgi/challenge-platform/h/g", (vo, meta) => {
      results.push({ vo, meta });
    }, 500);

    expect(posts).toBe(1);
    vi.advanceTimersByTime(500);
    expect(posts).toBe(2);
    expect(results).toHaveLength(0);

    vi.advanceTimersByTime(500);
    expect(results).toEqual([{ vo: null, meta: { timedOut: true, retries: 1 } }]);
    expect(ports[1]!.port1.closed).toBe(true);
    expect(ports[1]!.port1.onmessage).toBeNull();

    vi.advanceTimersByTime(60_000);
    expect(posts).toBe(2);
    expect(results).toHaveLength(1);
  });
});
