import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ calls: 0, body: "const A=1;" }));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () => {
      transport.calls++;
      return new Response(transport.body, {
        headers: {
          "content-type": "text/javascript",
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    },
  },
}));

import { handleFetch } from "../request";
import { memoClear, memoMatch, memoRemember } from "../memo";
import { cookiesResetForTests } from "../cookies";
import { encodeDestLegacy } from "../codec";

const ORIGIN = "https://zl.test";
const CHUNK = "https://cdn.example/serp/_app/immutable/chunks/a.js";

const mkReq = (url = CHUNK, destination = "script") =>
  ({
    url,
    method: "GET",
    mode: "cors",
    destination,
    credentials: "same-origin",
    referrer: "",
    body: null,
    headers: new Headers(),
  }) as unknown as Request;

const imm = {
  "cache-control": "public, max-age=31536000, immutable",
  "content-type": "text/javascript",
};

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("repeat-request memo (#856)", () => {
  beforeEach(() => {
    memoClear();
    transport.calls = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("answers a repeat for the same client from memory", async () => {
    memoRemember(mkReq(), new Response("const A=1;", { headers: imm }), "c-1");
    await flush();
    const hit = memoMatch(mkReq(), "c-1");
    expect(hit).not.toBeNull();
    expect(await hit!.text()).toBe("const A=1;");
    expect(hit!.headers.get("content-type")).toContain("text/javascript");
    expect(hit!.headers.get("content-encoding")).toBeNull();
  });

  it("never crosses clients", async () => {
    memoRemember(mkReq(), new Response("const A=1;", { headers: imm }), "c-1");
    await flush();
    expect(memoMatch(mkReq(), "c-2")).toBeNull();
    expect(memoMatch(mkReq())).toBeNull();
  });

  it("refuses uncacheable answers and set-cookie", async () => {
    memoRemember(mkReq(), new Response("x", { headers: { ...imm, "cache-control": "no-store" } }), "c-1");
    memoRemember(mkReq(), new Response("x", { headers: { ...imm, "cache-control": "private" } }), "c-1");
    memoRemember(mkReq(), new Response("x", { headers: { ...imm, "cache-control": "no-cache" } }), "c-1");
    memoRemember(
      mkReq("https://cdn.example/c.js"),
      new Response("x", { headers: { ...imm, "set-cookie": "a=b" } }),
      "c-1",
    );
    memoRemember(mkReq("https://cdn.example/d.js"), new Response("x", { headers: { ...imm, "cache-control": "max-age=1" } }), "c-1");
    await flush();
    for (const u of [CHUNK, "https://cdn.example/c.js", "https://cdn.example/d.js"])
      expect(memoMatch(mkReq(u), "c-1")).toBeNull();
  });

  it("only covers GET script/style subresources", async () => {
    memoRemember(mkReq(CHUNK, "image"), new Response("x", { headers: imm }), "c-1");
    const post = { ...(mkReq() as unknown as Record<string, unknown>), method: "POST" } as unknown as Request;
    memoRemember(post, new Response("x", { headers: imm }), "c-1");
    const nav = { ...(mkReq() as unknown as Record<string, unknown>), mode: "navigate" } as unknown as Request;
    memoRemember(nav, new Response("x", { headers: imm }), "c-1");
    await flush();
    expect(memoMatch(mkReq(CHUNK, "image"), "c-1")).toBeNull();
    expect(memoMatch(post, "c-1")).toBeNull();
    expect(memoMatch(nav, "c-1")).toBeNull();
  });

  it("expires on its own TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T11:00:00Z"));
    memoRemember(mkReq(), new Response("const A=1;", { headers: imm }), "c-1");
    await flush();
    expect(memoMatch(mkReq(), "c-1")).not.toBeNull();
    vi.setSystemTime(new Date("2026-12-14T11:00:31Z"));
    expect(memoMatch(mkReq(), "c-1")).toBeNull();
  });
});

describe("repeat-request memo through the engine (#856)", () => {
  const store = new Map<string, Response>();
  const fakeCache = {
    match: async (req: Request) => store.get(req.url)?.clone() ?? null,
    put: async (req: Request, resp: Response) => {
      const kept = resp.clone();
      await resp.arrayBuffer();
      store.set(req.url, kept);
    },
    delete: async (req: Request) => store.delete(req.url),
    keys: async () => [...store.keys()].map((url) => new Request(url)),
  };

  beforeEach(() => {
    cookiesResetForTests();
    memoClear();
    store.clear();
    transport.calls = 0;
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("caches", {
      keys: async () => [],
      open: async () => fakeCache,
      delete: async () => true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const mkEvent = () => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: mkReq(ORIGIN + encodeDestLegacy(CHUNK)),
      clientId: "c-1",
      resultingClientId: "c-1",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  it("serves the second identical GET without touching the transport", async () => {
    const first = mkEvent();
    handleFetch(first.ev);
    const servedA = await first.armed[0]!;
    expect(servedA.status).toBe(200);
    const bodyA = await servedA.text();
    expect(transport.calls).toBe(1);

    const second = mkEvent();
    handleFetch(second.ev);
    const servedB = await second.armed[0]!;
    expect(servedB.status).toBe(200);
    expect(await servedB.text()).toBe(bodyA);
    expect(transport.calls).toBe(1);
  });
});
