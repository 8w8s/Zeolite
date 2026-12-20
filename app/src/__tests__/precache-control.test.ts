import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: { ready: async () => {} },
  altRegister: () => {},
  altConfigured: () => false,
  altEndpoint: () => null,
}));

vi.mock("../ws-runtime", () => ({
  wsBridge: { open: () => {}, closeAll: () => {} },
  wsRelayBridge: { open: () => {}, closeAll: () => {} },
}));

import { messageListener, type ControlMessage } from "../control";
import { enginePrecache, type PrecacheReport } from "../engine-precache";

const ORIGIN = "https://w.example.org";
const SCRIPT = ORIGIN + "/zlsw/sw.js";
const deps = { ready: Promise.resolve(), persistRoute: async () => {} };

function event(sourceUrl: string, type: ControlMessage["type"] = "zl:embedderOrigin", origin = ORIGIN, precache = true) {
  const posted: unknown[] = [];
  const held: Promise<unknown>[] = [];
  const ev = {
    data: { type, origin, precache } as ControlMessage,
    ports: [{ postMessage: (value: unknown) => posted.push(value), close: () => {} }],
    source: { url: sourceUrl, id: "host-1" },
    waitUntil: (promise: Promise<unknown>) => { held.push(promise); },
  } as unknown as ExtendableMessageEvent;
  return { ev, posted, held };
}

describe("host-triggered engine precache", () => {
  beforeEach(() => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: SCRIPT },
      registration: { active: { scriptURL: SCRIPT }, scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("starts after activation without holding the control reply hostage", async () => {
    let release: (value: PrecacheReport) => void = () => {};
    const warming = new Promise<PrecacheReport>((resolve) => { release = resolve; });
    const warm = vi.spyOn(enginePrecache, "warm").mockReturnValue(warming);
    const { ev, posted, held } = event(ORIGIN + "/");

    messageListener(deps)(ev);
    expect(warm).toHaveBeenCalledTimes(1);
    expect(held).toHaveLength(2);
    expect(held[0]).toBe(warming);

    await held[1];
    expect(posted[0]).toMatchObject({ ok: true });
    release({ cached: 0, total: 35, failed: [], complete: false });
    await held[0];
  });

  it("refuses a proxied-page trigger", async () => {
    const warm = vi.spyOn(enginePrecache, "warm").mockResolvedValue({
      cached: 0,
      total: 35,
      failed: [],
      complete: true,
    });
    const { ev, posted, held } = event(ORIGIN + "/j/abc");
    messageListener(deps)(ev);
    expect(warm).not.toHaveBeenCalled();
    expect(held).toHaveLength(1);
    await held[0];
    expect(posted[0]).toMatchObject({ ok: false, error: "host-only control message" });
  });

  it("refuses an invalid embedder origin", async () => {
    const warm = vi.spyOn(enginePrecache, "warm");
    const { ev, posted, held } = event(ORIGIN + "/", "zl:embedderOrigin", "http://insecure.example");
    messageListener(deps)(ev);
    expect(warm).not.toHaveBeenCalled();
    expect(held).toHaveLength(1);
    await held[0];
    expect(posted[0]).toMatchObject({ ok: false, error: "bad zl:embedderOrigin" });
  });

  it("does not warm a first-visit installing worker", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: SCRIPT },
      registration: { active: null, scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    const warm = vi.spyOn(enginePrecache, "warm").mockResolvedValue({
      cached: 0,
      total: 35,
      failed: [],
      complete: true,
    });
    const { ev, posted, held } = event(ORIGIN + "/", "zl:embedderOrigin", ORIGIN, false);
    messageListener(deps)(ev);
    expect(warm).not.toHaveBeenCalled();
    expect(held).toHaveLength(1);
    await held[0];
    expect(posted[0]).toMatchObject({ ok: true });
  });

  it("does not warm an installing worker during an update", async () => {
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: SCRIPT },
      registration: {
        active: { scriptURL: SCRIPT, state: "activated" },
        installing: { scriptURL: SCRIPT, state: "installing" },
        waiting: null,
        scope: ORIGIN + "/",
      },
      clients: { get: async () => null },
    });
    const warm = vi.spyOn(enginePrecache, "warm");
    const { ev, posted, held } = event(ORIGIN + "/", "zl:embedderOrigin", ORIGIN, false);
    messageListener(deps)(ev);
    expect(warm).not.toHaveBeenCalled();
    expect(held).toHaveLength(1);
    await held[0];
    expect(posted[0]).toMatchObject({ ok: true });
  });

  it("does not warm for unrelated host messages", async () => {
    const warm = vi.spyOn(enginePrecache, "warm");
    const { ev, held } = event(ORIGIN + "/", "zl:ping");
    messageListener(deps)(ev);
    expect(warm).not.toHaveBeenCalled();
    expect(held).toHaveLength(1);
    await held[0];
  });
});
