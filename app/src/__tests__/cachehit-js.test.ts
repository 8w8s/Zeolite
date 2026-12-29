import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transportMock = vi.hoisted(() => ({
  calls: 0,
  handler: async (): Promise<Response> => {
    throw new Error("the cache hit must serve without an upstream fetch");
  },
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () => {
      transportMock.calls++;
      return transportMock.handler();
    },
  },
}));

import { handleFetch } from "../request";
import { cookiesResetForTests } from "../cookies";
import { memoClear, memoMatch, memoRemember } from "../memo";
import { encodeDestLegacy, recoverPath } from "../codec";
import { VCTX } from "../swstate";
import { ZL_PRETRANSFORMED } from "../stream-cache";
import { pretransformedKey } from "../request/page-cache";

const ORIGIN = "https://zl.test";
const MODULE = "https://site.example/assets/app.js";
const HASHED_MODULE = "https://site.example/assets/app-a3f19bc2.js";
const PAGE = "https://site.example/frame";
const ANC_BODY = 'const title=__zlAncStr("topTitle");';
const RAW_ANC = "const title=top.document.title;";
const RAW_BODY =
  'const Bg={en:()=>pt(()=>import("./index-BynxPbO3.js"),[])};';

const mkEvent = (routeUrl: string, destination: string, clientId = "c-1") => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method: "GET",
      mode: "cors",
      destination,
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
    },
    clientId,
    resultingClientId: clientId,
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

const stubSelf = (clientUrl?: string, frameType = "top-level") =>
  vi.stubGlobal("self", {
    location: { origin: ORIGIN },
    registration: { scope: ORIGIN + "/" },
    clients: {
      get: async () => clientUrl ? { url: clientUrl, frameType, type: "window" } : null,
    },
  });

const memoReq = (url = ORIGIN + encodeDestLegacy(MODULE)) =>
  ({
    url,
    method: "GET",
    mode: "cors",
    destination: "script",
    credentials: "same-origin",
    referrer: "",
    body: null,
    headers: new Headers(),
  }) as unknown as Request;

const flushMemo = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const responseFrom = async (armed: Promise<Response>[]): Promise<Response> => {
  const pending = armed[0];
  if (!pending) throw new Error("fetch response missing");
  return pending;
};

describe("cache-hit JS transform parity", () => {
  const puts: Response[] = [];

  const stubCache = (body: string, extraHeaders: Record<string, string> = {}) =>
    vi.stubGlobal("caches", {
      open: async (name: string) => ({
        match: async () => name === "zeolite-jar-profile-v1" ? undefined :
          new Response(body, {
            headers: {
              "content-type": "application/javascript",
              "cache-control": "max-age=600",
              "x-zl-cached-at": String(Date.now()),
              ...extraHeaders,
            },
          }),
        put: async (_req: Request, resp: Response) => void puts.push(resp),
        delete: async () => true,
        keys: async () => [] as Request[],
      }),
    });

  beforeEach(() => {
    memoClear();
    cookiesResetForTests();
    transportMock.calls = 0;
    transportMock.handler = async (): Promise<Response> => {
      throw new Error("the cache hit must serve without an upstream fetch");
    };
    VCTX.clear();
    puts.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("repairs a stale raw JS entry at serve: the dynamic import routes against the module URL", async () => {
    stubSelf();
    stubCache(RAW_BODY);
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(MODULE), "script");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toContain("application/javascript");
    const body = await served.text();

    expect(body).not.toContain('import("./index-BynxPbO3.js")');
    const m = body.match(/import\("([^"]+)"\)/);
    expect(m).toBeTruthy();
    expect(recoverPath(new URL(m![1], ORIGIN).pathname)).toBe(
      "https://site.example/assets/index-BynxPbO3.js",
    );
    expect(transportMock.calls).toBe(0);
    for (let i = 0; i < 100 && puts.length === 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(puts.length).toBe(1);
    const healed = await puts[0].text();
    expect(healed).not.toContain('import("./index-BynxPbO3.js")');
  });

  it("serves an already-composed entry unchanged: the passes are idempotent, no write-back", async () => {
    stubSelf();
    const composed =
      'const Bg={en:()=>pt(()=>import("' +
      encodeDestLegacy("https://site.example/assets/chunk.js") +
      '"),[])};';
    stubCache(composed);
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(MODULE), "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(composed);
    expect(transportMock.calls).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(puts.length).toBe(0);
  });

  it("keeps the raw serve for worker-destination hits: cached worker copies are composed by the fresh path", async () => {
    stubSelf();
    stubCache(RAW_BODY);
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(MODULE), "worker");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(RAW_BODY);
    expect(transportMock.calls).toBe(0);
  });
});


describe("ancestor memo mode isolation", () => {
  it("scopes ordinary memo entries by mode", async () => {
    const req = memoReq();
    const headers = { "cache-control": "max-age=600", "content-type": "application/javascript" };
    memoRemember(req, new Response("plain", { headers }), "c-memo", undefined, "0|0");
    memoRemember(req, new Response("ancestor", { headers }), "c-memo", undefined, "1|1");
    await flushMemo();
    const plain = memoMatch(req, "c-memo", "0|0");
    const ancestor = memoMatch(req, "c-memo", "1|1");
    if (!plain || !ancestor) throw new Error("mode memo entry missing");
    expect(await plain.text()).toBe("plain");
    expect(await ancestor.text()).toBe("ancestor");
    expect(memoMatch(req, "c-memo", "1|0")).toBeNull();
  });

  it("scopes immutable shared memo entries by mode", async () => {
    const req = memoReq(ORIGIN + encodeDestLegacy(HASHED_MODULE));
    const headers = {
      "cache-control": "public, max-age=31536000, immutable",
      "content-type": "application/javascript",
    };
    memoRemember(req, new Response(ANC_BODY, { headers }), "c-imm", HASHED_MODULE, "1|1");
    await flushMemo();
    expect(memoMatch(req, "c-imm", "1|1")).not.toBeNull();
    expect(memoMatch(req, "c-imm", "0|0")).toBeNull();
    expect(memoMatch(req, "c-imm")).toBeNull();
  });

  it("keeps unmoded raw memo entries out of moded lookups", async () => {
    const req = memoReq();
    memoRemember(req, new Response(RAW_ANC, {
      headers: { "cache-control": "max-age=600", "content-type": "application/javascript" },
    }), "c-raw");
    await flushMemo();
    expect(memoMatch(req, "c-raw", "1|1")).toBeNull();
    expect(memoMatch(req, "c-raw")).not.toBeNull();
  });
});

describe("ancestor persistent cache guard", () => {
  it("serves a same-mode tagged hit without transport", async () => {
    stubSelf(ORIGIN + encodeDestLegacy(PAGE), "nested");
    stubCache(ANC_BODY, {
      [ZL_PRETRANSFORMED]: pretransformedKey("js", MODULE, "|1|1"),
    });
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(MODULE), "script", "c-same");
    handleFetch(ev);
    const served = await responseFrom(armed);
    expect(await served.text()).toBe(ANC_BODY);
    expect(transportMock.calls).toBe(0);
  });

  it("falls through when an approved body has a mismatched mode tag", async () => {
    stubSelf(ORIGIN + encodeDestLegacy(PAGE), "nested");
    stubCache(ANC_BODY, {
      [ZL_PRETRANSFORMED]: pretransformedKey("js", MODULE, "|1|0"),
    });
    transportMock.handler = async () => new Response("const live=true;", {
      headers: { "content-type": "application/javascript", "cache-control": "max-age=600" },
    });
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy(MODULE), "script", "c-mismatch");
    handleFetch(ev);
    const served = await responseFrom(armed);
    expect(await served.text()).toBe("const live=true;");
    expect(transportMock.calls).toBe(1);
  });

  it("repeats approved output from mode memo without persistent write-back", async () => {
    stubSelf(ORIGIN + encodeDestLegacy(PAGE), "nested");
    stubCache(ANC_BODY, {
      [ZL_PRETRANSFORMED]: pretransformedKey("js", MODULE, "|1|0"),
    });
    transportMock.handler = async () => new Response(RAW_ANC, {
      headers: {
        "content-type": "application/javascript",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
    const first = mkEvent(ORIGIN + encodeDestLegacy(MODULE), "script", "c-approved");
    handleFetch(first.ev);
    const firstServed = await responseFrom(first.armed);
    const firstBody = await firstServed.text();
    expect(firstBody).toContain('__zlAncStr("topTitle")');
    expect(transportMock.calls).toBe(1);
    await flushMemo();

    const second = mkEvent(ORIGIN + encodeDestLegacy(MODULE), "script", "c-approved");
    handleFetch(second.ev);
    const secondServed = await responseFrom(second.armed);
    expect(await secondServed.text()).toBe(firstBody);
    expect(transportMock.calls).toBe(1);
    await flushMemo();
    expect(puts.length).toBe(0);
  });
});
