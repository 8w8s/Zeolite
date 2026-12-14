
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  initCalls: [] as string[],
  resets: 0,
  fetches: 0,
  gate: null as Promise<void> | null,
}));

vi.mock("../libcurl-transport-vendored", async () => {
  const { setTransportState, transportState } = await import("../transport-lifecycle");
  return {
    uploadStreamingSupported: () => false,
    init: async (cfg: { websocket: string }) => {
      h.initCalls.push(cfg.websocket);
      setTransportState("connecting", "init test");
      if (h.gate) await h.gate;
      setTransportState("connected", "init ok test");
    },
    fetch: () => {
      h.fetches++;
      return Promise.resolve(new Response("ok", { status: 200 }));
    },
    isConnectClassError: () => false,
    reset: () => {
      h.resets++;
      if (transportState() === "connecting" || transportState() === "connected") {
        setTransportState("dead", "singleton reset");
      }
    },
    setEngine: () => {},
    currentEngine: () => "libcurl",
    openWebSocket: () => {
      throw new Error("not used here");
    },
  };
});

import { setPrimaryWisp, wispTransport } from "../transport";
import { setTransportState, transportState, waitForTransportState } from "../transport-lifecycle";
import { setPrimaryWispOverride } from "../config";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  h.initCalls.length = 0;
  h.resets = 0;
  h.fetches = 0;
  h.gate = null;
  setPrimaryWispOverride(null);
  setTransportState("idle", "test cleanup");
});

describe("primary wisp re-arm reconnect (the dead-transport park)", () => {
  it("re-arming while connected kicks the reconnect instead of leaving the transport dead", async () => {
    setTransportState("connected", "test setup");
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.initCalls).toEqual(["wss://relay.example/wisp/"]);
    expect(transportState()).toBe("connected");
    
    expect(await waitForTransportState("connected", 50)).toBe(true);
  });

  it("a request parked mid-swap resolves when the new socket opens", async () => {
    setTransportState("connected", "test setup");
    let openTheGate = () => {};
    h.gate = new Promise<void>((r) => { openTheGate = r; });
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    const parked = waitForTransportState("connected", 1000);
    await tick();
    expect(transportState()).toBe("connecting");
    openTheGate();
    expect(await parked).toBe(true);
    expect(h.initCalls).toEqual(["wss://relay.example/wisp/"]);
  });

  it("a request parked while the transport is connecting waits for the socket instead of dispatching into it", async () => {
    setTransportState("connected", "warm");
    await wispTransport.fetch("https://a.example/warm");
    expect(h.fetches).toBe(1);

    setTransportState("connecting", "relay swap");
    const parked = wispTransport.fetch("https://a.example/submit", { method: "POST", body: "x" });
    await tick();
    await tick();
    expect(h.fetches).toBe(1);

    setTransportState("connected", "new socket open");
    expect((await parked).status).toBe(200);
    expect(h.fetches).toBe(2);
  });

  it("an arming from idle never marks the transport dead", async () => {
    expect(transportState()).toBe("idle");
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.resets).toBe(1);
    expect(transportState()).toBe("connected");
  });

  it("re-arming the same URL is a no-op: no reset, no reconnect", async () => {
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.initCalls.length).toBe(1);
    expect(setPrimaryWisp("wss://relay.example/wisp/")).toBe(true);
    await tick();
    expect(h.initCalls.length).toBe(1);
    expect(h.resets).toBe(1);
    expect(transportState()).toBe("connected");
  });
});
