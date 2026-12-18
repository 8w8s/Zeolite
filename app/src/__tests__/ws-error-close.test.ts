import { afterEach, describe, expect, it, vi } from "vitest";
import { applyWs } from "../bootstrap/ws";

const ctlState = vi.hoisted(() => ({
  ctl: null as { postMessage(msg: unknown, transfer?: unknown[]): void } | null,
}));
vi.mock("../bootstrap/siteid", () => ({ swc: () => ctlState.ctl }));

class FakeCloseEvent extends Event {
  code: number;
  wasClean: boolean;
  constructor(type: string, init?: { code?: number; wasClean?: boolean }) {
    super(type);
    this.code = init?.code ?? 0;
    this.wasClean = init?.wasClean ?? false;
  }
}

class FakePort {
  peer: FakePort | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  postMessage(m: unknown) {
    const p = this.peer;
    if (p && !p.closed) queueMicrotask(() => p.onmessage?.({ data: m }));
  }
  close() {
    this.closed = true;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(cond: () => boolean) {
  for (let i = 0; !cond() && i < 200; i++) await tick();
}

function harness() {
  const port1 = new FakePort();
  const port2 = new FakePort();
  port1.peer = port2;
  port2.peer = port1;
  vi.stubGlobal("MessageChannel", function () {
    return { port1, port2 };
  });
  let seenPort: FakePort | null = null;
  ctlState.ctl = {
    postMessage(_msg: unknown, transfer?: unknown[]) {
      seenPort = (transfer?.[0] as FakePort) ?? null;
    },
  };
  const w: Record<string, unknown> = { WebSocket: globalThis.WebSocket };
  applyWs(w);
  const WS = w.WebSocket as new (u: string) => WebSocket;
  return { ws: new WS("wss://relay.example/ws"), port1, port2, seenPort: () => seenPort };
}

afterEach(() => {
  vi.unstubAllGlobals();
  ctlState.ctl = null;
});

describe("page WebSocket terminal ordering (#61 residual)", () => {
  it("turns a bridge error with no close into error then a 1006 close", async () => {
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const h = harness();
    const order: string[] = [];
    let seen: { code: number; wasClean: boolean } | null = null;
    h.ws.onerror = () => order.push("error");
    h.ws.onclose = (ev: CloseEvent) => {
      order.push("close");
      seen = { code: ev.code, wasClean: ev.wasClean };
    };
    expect(h.seenPort()).toBe(h.port2);
    h.port2.postMessage({ ev: "error", error: "open timeout" });
    await settle(() => h.ws.readyState === 3);
    await tick();
    expect(order).toEqual(["error", "close"]);
    expect(seen).toEqual({ code: 1006, wasClean: false });
    expect(h.port1.closed).toBe(true);
  });

  it("ignores a close that follows the error, so listeners run once", async () => {
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const h = harness();
    let closes = 0;
    h.ws.onclose = () => {
      closes++;
    };
    h.port2.postMessage({ ev: "error", error: "boom" });
    h.port2.postMessage({ ev: "close", code: 1006, clean: false });
    await settle(() => h.ws.readyState === 3);
    await tick();
    expect(closes).toBe(1);
    expect(h.port1.closed).toBe(true);
  });

  it("releases the port after a clean bridge close", async () => {
    vi.stubGlobal("CloseEvent", FakeCloseEvent);
    const h = harness();
    let seen: { code: number; wasClean: boolean } | null = null;
    h.ws.onclose = (ev: CloseEvent) => {
      seen = { code: ev.code, wasClean: ev.wasClean };
    };
    h.port2.postMessage({ ev: "open", protocol: "" });
    h.port2.postMessage({ ev: "close", code: 1000, clean: true });
    await settle(() => h.ws.readyState === 3);
    await tick();
    expect(seen).toEqual({ code: 1000, wasClean: true });
    expect(h.port1.closed).toBe(true);
  });
});
