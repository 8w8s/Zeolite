import { beforeEach, describe, expect, it } from "vitest";
import {
  MENURA_SUBPROTOCOL,
  clearWispAuth,
  configureTransportNegotiation,
  installWispAuthSocket,
  nativeEarlyActive,
  transportNegotiation,
} from "../wisp-auth";
import { setPrimaryWispOverride, setTransportProfile } from "../config";
import { setTransport } from "../transport";

const URL_ = "ws://127.0.0.1:6002/wisp/";

function info(exts: number[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(7 + exts.length * 5);
  out[0] = 0x05;
  out[5] = 2;
  out[6] = 1;
  exts.forEach((id, i) => (out[7 + i * 5] = id));
  return out;
}

class FakeWs {
  protocol = MENURA_SUBPROTOCOL;
  handlers = new Map<string, Array<(ev: unknown) => void>>();
  constructor(_u: string | URL, _p?: string | string[]) {
    made.push(this);
  }
  addEventListener(t: string, fn: (ev: unknown) => void) {
    this.handlers.set(t, [...(this.handlers.get(t) ?? []), fn]);
  }
  fire(t: string, ev: unknown = {}) {
    for (const fn of this.handlers.get(t) ?? []) fn(ev);
  }
  send() {}
}
const made: FakeWs[] = [];

describe("menura relay reconnect", () => {
  beforeEach(() => {
    made.length = 0;
    clearWispAuth();
    setPrimaryWispOverride(URL_);
    setTransportProfile("menura");
    configureTransportNegotiation("menura");
  });

  it("re-arms early data and hints on the socket that replaces a closed relay socket", () => {
    const g = { WebSocket: FakeWs as unknown as typeof WebSocket };
    installWispAuthSocket(g);
    new g.WebSocket(URL_, ["wisp"]);
    made[0]!.fire("message", { data: info([0x48, 0x49]).buffer });
    expect(nativeEarlyActive()).toBe(true);
    made[0]!.fire("close");
    expect(nativeEarlyActive()).toBe(false);

    new g.WebSocket(URL_, ["wisp"]);
    made[1]!.fire("message", { data: info([0x48, 0x49]).buffer });
    expect(nativeEarlyActive()).toBe(true);
    expect(transportNegotiation().extensions).toEqual([0x48, 0x49]);
  });

  it("re-saving the same profile keeps what the live relay socket negotiated", () => {
    const g = { WebSocket: FakeWs as unknown as typeof WebSocket };
    installWispAuthSocket(g);
    new g.WebSocket(URL_, ["wisp"]);
    made[0]!.fire("message", { data: info([0x48, 0x49]).buffer });
    configureTransportNegotiation("menura");
    expect(nativeEarlyActive()).toBe(true);
    expect(transportNegotiation().extensions).toEqual([0x48, 0x49]);
    configureTransportNegotiation("wisp");
    expect(nativeEarlyActive()).toBe(false);
    expect(transportNegotiation().extensions).toEqual([]);
  });

  it("a rejected relay URL leaves the live relay negotiation alone", () => {
    const g = { WebSocket: FakeWs as unknown as typeof WebSocket };
    installWispAuthSocket(g);
    new g.WebSocket(URL_, ["wisp"]);
    made[0]!.fire("message", { data: info([0x48, 0x49]).buffer });
    expect(setTransport("menura", "http://not-a-wisp-url/")).toBe(false);
    expect(nativeEarlyActive()).toBe(true);
    expect(transportNegotiation().extensions).toEqual([0x48, 0x49]);
  });
});
