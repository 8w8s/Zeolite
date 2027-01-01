import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { navLoopResetForTests } from "../navloop";

const transportMock = vi.hoisted(() => ({
  calls: 0,
  urls: [] as string[],
  queue: [] as Response[],
  inits: [] as Array<{ method?: string; headers?: Headers; body?: unknown } | undefined>,
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string, init?: { method?: string; headers?: Headers; body?: unknown }) => {
      transportMock.calls++;
      transportMock.urls.push(url);
      transportMock.inits.push(init ? { method: init.method, headers: init.headers, body: init.body } : undefined);
      const queued = transportMock.queue.shift();
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/plain" } });
    },
  },
}));

import { handleFetch, routeReady } from "../request";
import { navPut, navStoreReset } from "../navstore";
import { b64uEncode, buildNavSetUrl, decodeNavHandle, encodeNavHandle, NAVH_TTL_MS, setRouteKey, setScheme } from "../codec";
import { setQueryRoutes, VCTX } from "../swstate";
import { establishContext } from "../vctx";

const ORIGIN = "https://engine.example";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));
const HOME = "https://site.example";
const PATH = "/join/6ae3/game/6ae3-player";

const mkEvent = (routeUrl: string, mode: string, destination: string, method = "GET") => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method,
      mode,
      destination,
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
    },
    clientId: "doc-1",
    resultingClientId: "doc-1-new",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

beforeEach(async () => { navLoopResetForTests();

  await routeReady;
  setScheme("/j/");
  setRouteKey(KEY);
  setQueryRoutes(true);
  transportMock.calls = 0;
  transportMock.urls = [];
  transportMock.inits = [];
  transportMock.queue = [];
  establishContext(VCTX, "doc-1", HOME + "/");
  navStoreReset();
  vi.stubGlobal("self", {
    location: { origin: ORIGIN },
    registration: { scope: ORIGIN + "/" },
    clients: { get: async () => null },
  });
  vi.stubGlobal("caches", {
    open: async () => {
      throw new Error("no cache storage");
    },
  });
});

describe("bare-path context navigation redirects to the visible query-shape form", () => {
  it("redirects a GET navigation on a bare same-origin path with a client context", async () => {
    const { ev, armed } = mkEvent(ORIGIN + PATH, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(302);
    const loc = served.headers.get("location")!;

    expect(loc.startsWith("/zlsw/navset?h=")).toBe(true);
    const h = new URL(loc, ORIGIN).searchParams.get("h")!;
    expect(decodeNavHandle(h)).toBe(HOME);
    expect(transportMock.calls).toBe(0);
  });

  it("keeps the direct serve for subresource fetches (no redirect)", async () => {
    const { ev, armed } = mkEvent(ORIGIN + PATH, "cors", "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual([HOME + PATH]);
  });

  it("keeps the direct serve for POST navigations (a redirect would strip the body)", async () => {
    const { ev, armed } = mkEvent(ORIGIN + PATH, "navigate", "document", "POST");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual([HOME + PATH]);
  });

  it("fails closed without a route key (the bare-path serve stands)", async () => {
    setRouteKey(null);
    const { ev, armed } = mkEvent(ORIGIN + PATH, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual([HOME + PATH]);
  });

  it("fails closed when query routes are disabled", async () => {
    setQueryRoutes(false);
    const { ev, armed } = mkEvent(ORIGIN + PATH, "navigate", "document");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls).toEqual([HOME + PATH]);
  });

  it("serves the committed clean form through the nav-store branch on the next hop", async () => {

    const ns = buildNavSetUrl(HOME + PATH)!;
    const first = mkEvent(ORIGIN + ns.url, "navigate", "document");
    handleFetch(first.ev);
    const redir = await first.armed[0]!;
    expect(redir.status).toBe(302);
    expect(redir.headers.get("location")).toBe(PATH);
    const second = mkEvent(ORIGIN + PATH, "navigate", "document");
    handleFetch(second.ev);
    const doc = await second.armed[0]!;
    expect(doc.status).toBe(200);
    expect(transportMock.urls).toEqual([HOME + PATH]);
  });

  it("rehydrates a clean-URL pane's context from the nav-store record after a worker restart", async () => {

    VCTX.clear();
    const token = encodeNavHandle(HOME, NAVH_TTL_MS, undefined);
    expect(token).toBeTruthy();
    navPut("doc-1", new URL(ORIGIN + PATH), {
      token: token!,
      exp: Date.now() + NAVH_TTL_MS,
      origin: HOME,
      at: Date.now(),
    });
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async (id: string) => (id === "doc-1" ? { url: ORIGIN + PATH } : null) },
    });
    const { ev, armed } = mkEvent(ORIGIN + "/api/thing", "cors", "script");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe(HOME + "/api/thing");
  });

  it("rehydrates a clean-URL pane after a worker restart even when its committed nav-store handle expired", async () => {
    VCTX.clear();
    const token = encodeNavHandle(HOME, -1)!;
    expect(token).toBeTruthy();
    await navPut("doc-1", new URL(ORIGIN + "/login"), {
      token,
      exp: Date.now() - 1000,
      origin: HOME,
      at: Date.now() - 180_000,
    });
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async (id: string) => (id === "doc-1" ? { url: ORIGIN + "/login" } : null) },
    });
    const { ev, armed } = mkEvent(ORIGIN + "/api/auth/verify_magic_link", "cors", "", "POST");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    expect(transportMock.urls[0]).toBe(HOME + "/api/auth/verify_magic_link");
  });

  it("serves Sec-Purpose: prefetch navigate requests directly without redirecting to navset or clobbering VCTX", async () => {
    const cdnUrl = "https://cdn.example/chunk.css";
    const marker = "/__zl_nav__/" + b64uEncode(new TextEncoder().encode(cdnUrl));
    const armed: Promise<Response>[] = [];
    const prefetchEv = {
      request: {
        url: ORIGIN + marker,
        method: "GET",
        mode: "navigate",
        destination: "document",
        credentials: "same-origin",
        referrer: ORIGIN + "/login",
        body: null,
        headers: new Headers({ "sec-purpose": "prefetch" }),
      },
      clientId: "doc-1",
      resultingClientId: "",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    handleFetch(prefetchEv);
    const prefetched = await armed[0]!;
    expect(prefetched.status).toBe(200);
    expect(transportMock.urls[0]).toBe(cdnUrl);

    const follow = mkEvent(ORIGIN + "/api/verify", "cors", "", "POST");
    handleFetch(follow.ev);
    const verified = await follow.armed[0]!;
    expect(verified.status).toBe(200);
    expect(transportMock.urls[1]).toBe(HOME + "/api/verify");
  });

  it("treats hidden-header prefetch navigates (empty resultingClientId with clientId) as prefetch without clobbering VCTX", async () => {
    establishContext(VCTX, "doc-1-new", "https://claude.ai/login");
    const cdnUrl = "https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/attestation.js";
    const marker = "/__zl_nav__/" + b64uEncode(new TextEncoder().encode(cdnUrl));
    const armed: Promise<Response>[] = [];
    const prefetchEv = {
      request: {
        url: ORIGIN + marker,
        method: "GET",
        mode: "navigate",
        destination: "document",
        credentials: "same-origin",
        referrer: ORIGIN + "/login",
        body: null,
        headers: new Headers(),
      },
      clientId: "doc-1-new",
      resultingClientId: "",
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    handleFetch(prefetchEv);
    const prefetched = await armed[0]!;
    expect(prefetched.status).toBe(200);
    expect(transportMock.urls[0]).toBe(cdnUrl);

    const followArmed: Promise<Response>[] = [];
    const followEv = {
      request: {
        url: ORIGIN + "/api/auth/verify_magic_link",
        method: "POST",
        mode: "cors",
        destination: "",
        credentials: "same-origin",
        referrer: ORIGIN + "/login",
        body: null,
        headers: new Headers(),
      },
      clientId: "doc-1-new",
      resultingClientId: "",
      respondWith: (p: Promise<Response>) => void followArmed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    handleFetch(followEv);
    const verified = await followArmed[0]!;
    expect(verified.status).toBe(200);
    expect(transportMock.urls[1]).toBe("https://claude.ai/api/auth/verify_magic_link");
  });
});
