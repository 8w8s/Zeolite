import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navLoopResetForTests } from "../navloop";

const transportMock = vi.hoisted(() => ({ urls: [] as string[] }));
const fetchMock = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string) => {
      transportMock.urls.push(url);
      return new Response("proxied", { headers: { "content-type": "text/html" } });
    },
  },
}));

import { handleFetch, routeReady } from "../request";
import { navPut, navStoreReset } from "../navstore";
import { b64uEncode, encodeNavHandle, NAVH_TTL_MS, setRouteKey, setScheme } from "../codec";
import { setQueryRoutes, VCTX } from "../swstate";
import { mintedTopLevelNav } from "../stray-toplevel";

const ORIGIN = "https://engine.example";
const DEST_ORIGIN = "https://example.com";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));

type Client = {
  id: string;
  url: string;
  type: string;
  frameType: string;
  postMessage: ReturnType<typeof vi.fn>;
};

let clients: Record<string, Client>;

const client = (id: string, url: string, frameType: string): Client => ({
  id,
  url,
  type: "window",
  frameType,
  postMessage: vi.fn(),
});

const mkEvent = (
  path: string,
  opts: {
    clientId?: string;
    resultingClientId?: string;
    replacesClientId?: string;
    destination?: string;
  } = {},
) => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: ORIGIN + path,
      method: "GET",
      mode: "navigate",
      destination: opts.destination ?? "document",
      credentials: "same-origin",
      referrer: "",
      body: null,
      headers: new Headers(),
    },
    clientId: opts.clientId ?? "",
    resultingClientId: opts.resultingClientId ?? "",
    replacesClientId: opts.replacesClientId ?? "",
    respondWith: (p: Response | Promise<Response>) => void armed.push(Promise.resolve(p)),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

const seed = async (root: string, clientId: string, path = "/") => {
  const token = encodeNavHandle(DEST_ORIGIN, NAVH_TTL_MS, root)!;
  await navPut(clientId, new URL(ORIGIN + path), {
    token,
    exp: Date.now() + NAVH_TTL_MS,
    root,
    origin: DEST_ORIGIN,
    at: Date.now(),
  });
};

beforeEach(async () => {
  navLoopResetForTests();
  await routeReady;
  setScheme("/j/");
  setRouteKey(KEY);
  setQueryRoutes(true);
  transportMock.urls = [];
  fetchMock.calls = [];
  navStoreReset();
  VCTX.clear();
  clients = {
    "shell-1": client("shell-1", ORIGIN + "/#view=browser", "top-level"),
    "tab-1": client("tab-1", ORIGIN + "/", "top-level"),
    "pane-1": client("pane-1", ORIGIN + "/", "nested"),
  };
  vi.stubGlobal("self", {
    location: { origin: ORIGIN },
    registration: { scope: ORIGIN + "/" },
    clients: {
      get: async (id: string) => clients[id] ?? null,
      matchAll: async () => Object.values(clients),
    },
  });
  vi.stubGlobal("fetch", async (input: Request | string) => {
    fetchMock.calls.push(typeof input === "string" ? input : input.url);
    return new Response("host", { headers: { "content-type": "text/html" } });
  });
  vi.stubGlobal("caches", {
    open: async () => {
      throw new Error("no cache storage");
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clean root navigation ownership", () => {
  it("keeps a shell root reload out of a pane global root record", async () => {
    await seed("shell-1", "pane-1");
    const { ev, armed } = mkEvent("/", {
      clientId: "shell-1",
      resultingClientId: "shell-1-new",
      replacesClientId: "shell-1",
    });
    handleFetch(ev);
    const served = await armed[0]!;
    expect(transportMock.urls).toEqual([]);
    expect(await served.text()).toBe("host");
    expect(fetchMock.calls).toContain(ORIGIN + "/");
    expect(mintedTopLevelNav(ev, new URL(ORIGIN + "/"))).toBe(false);
  });

  it("keeps a top-level proxied root reload on its own client record", async () => {
    await seed("shell-1", "tab-1");
    const { ev, armed } = mkEvent("/", {
      clientId: "tab-1",
      resultingClientId: "tab-1-new",
      replacesClientId: "tab-1",
    });
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual([DEST_ORIGIN + "/"]);
    expect(mintedTopLevelNav(ev, new URL(ORIGIN + "/"))).toBe(true);
  });

  it("recovers a nested root reload from the global record after a worker restart", async () => {
    await seed("shell-1", "pane-1");
    navStoreReset();
    VCTX.clear();
    const { ev, armed } = mkEvent("/", {
      clientId: "new-pane",
      resultingClientId: "new-pane-new",
      destination: "iframe",
    });
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual([DEST_ORIGIN + "/"]);
  });

  it("recovers a fresh root deep link while its different root client is live", async () => {
    await seed("shell-1", "pane-1");
    navStoreReset();
    VCTX.clear();
    const { ev, armed } = mkEvent("/", {
      clientId: "fresh-1",
      resultingClientId: "fresh-1-new",
    });
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual([DEST_ORIGIN + "/"]);
  });

  it("fails closed on a clientless root record whose root client is gone", async () => {
    await seed("old-shell", "pane-1");
    navStoreReset();
    VCTX.clear();
    const { ev, armed } = mkEvent("/", {
      resultingClientId: "new-shell",
    });
    handleFetch(ev);
    const served = await armed[0]!;
    expect(transportMock.urls).toEqual([]);
    expect(await served.text()).toBe("host");
  });

  it("keeps non-root deep link recovery independent of root client liveness", async () => {
    await seed("old-shell", "pane-1", "/deep?q=1");
    navStoreReset();
    VCTX.clear();
    const { ev, armed } = mkEvent("/deep?q=1", {
      clientId: "fresh-1",
      resultingClientId: "fresh-1-new",
    });
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual([DEST_ORIGIN + "/deep?q=1"]);
  });

  it("recovers a top-level root from its own IndexedDB record after a worker restart", async () => {
    await seed("shell-1", "tab-1");
    navStoreReset();
    VCTX.clear();
    const { ev, armed } = mkEvent("/", {
      clientId: "tab-1",
      resultingClientId: "tab-1-new",
      replacesClientId: "tab-1",
    });
    handleFetch(ev);
    await armed[0]!;
    expect(transportMock.urls).toEqual([DEST_ORIGIN + "/"]);
  });

  it("never hijacks a browser-initiated top-level shell reload of / when a nested pane is live", async () => {
    await seed("pane-1", "pane-1");
    const { ev, armed } = mkEvent("/", {
      clientId: "",
      resultingClientId: "shell-1-new",
      replacesClientId: "shell-1",
    });
    handleFetch(ev);
    const served = await armed[0]!;
    expect(transportMock.urls).toEqual([]);
    expect(await served.text()).toBe("host");
    expect(mintedTopLevelNav(ev, new URL(ORIGIN + "/"))).toBe(false);
  });

  it("iframe navsetRedirect to / does not poison the parent shell clientId on top-level reload", async () => {
    const token = encodeNavHandle(DEST_ORIGIN, NAVH_TTL_MS, "shell-1")!;
    const navset = mkEvent("/zlsw/navset?h=" + encodeURIComponent(token) + "&u=" + b64uEncode(new TextEncoder().encode("/")), {
      clientId: "shell-1",
      resultingClientId: "pane-1",
      destination: "iframe",
    });
    handleFetch(navset.ev);
    const redir = await navset.armed[0]!;
    expect(redir.status).toBe(302);
    expect(redir.headers.get("location")).toBe("/");

    // Iframe follows the 302 to / and must load the proxied site
    const paneLoad = mkEvent("/", {
      clientId: "shell-1",
      resultingClientId: "pane-1",
      destination: "iframe",
    });
    handleFetch(paneLoad.ev);
    await paneLoad.armed[0]!;
    expect(transportMock.urls).toEqual([DEST_ORIGIN + "/"]);

    // Now user reloads the top-level Xylene shell tab (shell-1) at /
    transportMock.urls = [];
    fetchMock.calls = [];
    const shellReload = mkEvent("/", {
      clientId: "shell-1",
      resultingClientId: "shell-1-new",
      replacesClientId: "shell-1",
      destination: "document",
    });
    handleFetch(shellReload.ev);
    const served = await shellReload.armed[0]!;
    expect(transportMock.urls).toEqual([]);
    expect(await served.text()).toBe("host");
    expect(fetchMock.calls).toContain(ORIGIN + "/");
  });

  it("never lets a nested pane root record hijack a shell reload of / even with shell clientId", async () => {
    await seed("pane-1", "pane-1");
    const { ev, armed } = mkEvent("/", {
      clientId: "shell-1",
      resultingClientId: "shell-1-new",
      replacesClientId: "shell-1",
    });
    handleFetch(ev);
    const served = await armed[0]!;
    expect(transportMock.urls).toEqual([]);
    expect(await served.text()).toBe("host");
  });
});
