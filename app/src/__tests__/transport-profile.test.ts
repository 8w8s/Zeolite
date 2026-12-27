import { beforeEach, describe, expect, it } from "vitest";
import {
  MENURA_SUBPROTOCOL,
  appendNativeExtension,
  clearWispAuth,
  configureTransportNegotiation,
  installWispAuthSocket,
  transportNegotiation,
} from "../wisp-auth";
import {
  menuraWispMode,
  setMenuraWispMode,
  setPrimaryWispOverride,
  setTransportProfile,
  transportProfile,
} from "../config";

interface FakeSocket {
  url: string;
  protocols?: string | string[];
}

function infoFrame(exts: Array<[number, number[]]>): Uint8Array<ArrayBuffer> {
  const size = 7 + exts.reduce((n, [, meta]) => n + 5 + meta.length, 0);
  const out = new Uint8Array(size);
  out[0] = 0x05;
  out[5] = 2;
  out[6] = 1;
  const dv = new DataView(out.buffer);
  let w = 7;
  for (const [id, meta] of exts) {
    out[w] = id;
    dv.setUint32(w + 1, meta.length, true);
    out.set(Uint8Array.from(meta), w + 5);
    w += 5 + meta.length;
  }
  return out;
}

function fakeGlobal(): {
  g: { WebSocket: typeof WebSocket };
  sent: unknown[];
  sockets: FakeSocket[];
} {
  const sent: unknown[] = [];
  const sockets: FakeSocket[] = [];
  class FakeWs {
    url: string;
    protocols?: string | string[];
    listeners: Array<(ev: { data: unknown }) => void> = [];
    constructor(url: string | URL, protocols?: string | string[]) {
      this.url = String(url);
      this.protocols = protocols;
      sockets.push(this as unknown as FakeSocket);
    }
    addEventListener(_type: string, fn: (ev: { data: unknown }) => void) {
      this.listeners.push(fn);
    }
    dispatch(data: unknown) {
      for (const fn of this.listeners) fn({ data });
    }
    send(d: unknown) {
      sent.push(d);
    }
    close() {}
  }
  const g = { WebSocket: FakeWs as unknown as typeof WebSocket };
  installWispAuthSocket(g);
  return { g, sent, sockets };
}

describe("transport profile (Menura first, WISP mode optional)", () => {
  beforeEach(() => {
    clearWispAuth();
    setPrimaryWispOverride(null);
    setTransportProfile("menura");
    configureTransportNegotiation("menura");
  });

  it("defaults to menura and enters WISP mode only when explicitly selected", () => {
    expect(transportProfile()).toBe("menura");
    expect(menuraWispMode()).toBe(false);
    expect(setTransportProfile("wisp")).toBe("wisp");
    expect(menuraWispMode()).toBe(true);
    expect(setTransportProfile("menura-wisp")).toBe("wisp");
    expect(menuraWispMode()).toBe(true);
    expect(setTransportProfile("nonsense")).toBe("menura");
    expect(setTransportProfile(undefined)).toBe("menura");
    expect(menuraWispMode()).toBe(false);
    expect(setMenuraWispMode(true)).toBe("wisp");
    expect(setMenuraWispMode(false)).toBe("menura");
    configureTransportNegotiation("menura");
    expect(transportNegotiation().profile).toBe("menura");
    expect(transportNegotiation().wispMode).toBe(false);
    configureTransportNegotiation("wisp");
    expect(transportNegotiation().profile).toBe("wisp");
    expect(transportNegotiation().wispMode).toBe(true);
  });

  it("adds NATIVE to a client INFO and keeps the extensions already there", () => {
    const base = infoFrame([[0x02, [3, 97, 100, 97]]]);
    const out = appendNativeExtension(base)!;
    expect(out.length).toBe(base.length + 5);
    expect(Array.from(out.slice(0, 7))).toEqual([0x05, 0, 0, 0, 0, 2, 1]);
    expect(out[7]).toBe(0x02);
    expect(out[16]).toBe(0x48);
    const again = appendNativeExtension(out)!;
    expect(again.length).toBe(out.length);
    expect(appendNativeExtension(new Uint8Array([0x01, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
  });

  it("offers wisp+menura first and announces NATIVE and HINTS once in default Menura mode", () => {
    setPrimaryWispOverride("ws://127.0.0.1:6002/wisp/");
    setTransportProfile("menura");
    configureTransportNegotiation("menura");
    const { g, sent, sockets } = fakeGlobal();
    const sock = new g.WebSocket("ws://127.0.0.1:6002/wisp/", ["wisp"]);
    expect(sockets[0]!.protocols).toEqual([MENURA_SUBPROTOCOL, "wisp"]);
    sock.send(infoFrame([]));
    expect(sent.length).toBe(1);
    const first = sent[0] as Uint8Array;
    expect(first.length).toBe(17);
    expect(first[7]).toBe(0x48);
    expect(first[12]).toBe(0x49);
    sock.send(infoFrame([]));
    expect((sent[1] as Uint8Array).length).toBe(7);
  });

  it("speaks standard WISP only when Menura is in WISP mode", () => {
    setPrimaryWispOverride("ws://127.0.0.1:6002/wisp/");
    setTransportProfile("wisp");
    configureTransportNegotiation("wisp");
    const { g, sent, sockets } = fakeGlobal();
    const sock = new g.WebSocket("ws://127.0.0.1:6002/wisp/", ["wisp"]);
    expect(sockets[0]!.protocols).toEqual(["wisp"]);
    sock.send(infoFrame([]));
    expect((sent[0] as Uint8Array).length).toBe(7);
  });

  it("ignores sockets that are not the primary relay", () => {
    setPrimaryWispOverride("ws://127.0.0.1:6002/wisp/");
    setTransportProfile("menura");
    configureTransportNegotiation("menura");
    const { g, sockets } = fakeGlobal();
    new g.WebSocket("ws://127.0.0.1:9999/wisp/", ["wisp"]);
    expect(sockets[0]!.protocols).toEqual(["wisp"]);
  });
});
