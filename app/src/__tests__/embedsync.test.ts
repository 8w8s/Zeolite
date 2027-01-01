import { afterEach, describe, expect, it, vi } from "vitest";
import { applyVloc } from "../bootstrap/vloc";
import { applyEmbedSync, softNavUrl, markNavReplace, takeNavReplace, railShape, railStarved, railWatchKey, railNext, type RailTries } from "../bootstrap/embedsync";
import { applyNavGuard } from "../bootstrap/navguard";
import { applyStorage } from "../bootstrap/storage";
import { PAGE_MESSAGES } from "../cpgate";

const ENGINE = "https://engine.host";
const ENTRY = "/j/abc123";

function makeWin(href: string, ss?: unknown) {
  const state = { href };
  const nat = {
    get href() {
      return state.href;
    },
    get hash() {
      return new URL(state.href).hash;
    },
    set hash(v: string) {
      const u = new URL(state.href);
      u.hash = v;
      state.href = u.href;
    },
    get origin() {
      return new URL(state.href).origin;
    },
    assign(u: string) {
      state.href = new URL(u, state.href).href;
    },
    replace(u: string) {
      state.href = new URL(u, state.href).href;
    },
    reload() {
    },
  };
  const hist = {
    pushState(_s: unknown, _t: string, u?: string | null) {
      if (u != null) state.href = new URL(u, state.href).href;
    },
    replaceState(_s: unknown, _t: string, u?: string | null) {
      if (u != null) state.href = new URL(u, state.href).href;
    },
  };
  const listeners: Record<string, Array<() => void>> = {};
  const w: Record<string, unknown> = {
    location: nat,
    history: hist,
    addEventListener(t2: string, fn: () => void) {
      (listeners[t2] ?? (listeners[t2] = [])).push(fn);
    },
    document: { title: "Example Domain" },
  };
  if (ss) w.sessionStorage = ss;
  return {
    w,
    state,
    fire(t2: string) {
      for (const fn of listeners[t2] ?? []) fn();
    },
  };
}

function stubController() {
  const calls: Array<[unknown, unknown[]]> = [];
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: {
        postMessage: (m: unknown, tr?: unknown[]) => {
          calls.push([m, tr ?? []]);
        },
      },
    },
  });
  return { calls };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("applyEmbedSync", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stays inert for a top-level document (no embedder to sync)", () => {
    const { w } = makeWin(ENGINE + ENTRY);
    const { calls } = stubController();
    w.parent = w;
    applyEmbedSync(w);
    expect(calls).toHaveLength(0);
  });

  it("posts zl:nav url+title to the registered embedder, then on vloc moves", async () => {
    const { w, fire } = makeWin(ENGINE + ENTRY);
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    applyVloc(w, "/one");
    applyEmbedSync(w);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({ type: "zl:getEmbedder" });
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ ok: true, origin: "https://app.example", url: "https://site.example/one" });
    await tick();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith(
      { zl: "nav", data: { url: "https://site.example/one", title: "Example Domain", clientId: "", favicon: "" } },
      "https://app.example",
    );

    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/two?q=1");
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      { zl: "nav", data: { url: "https://site.example/two?q=1", title: "Example Domain", clientId: "", favicon: "" } },
      "https://app.example",
    );
    fire("load");
    expect(parent.postMessage).toHaveBeenCalledTimes(3);
  });

  it("installs nothing without a registered embedder (fail closed)", async () => {
    const { w } = makeWin(ENGINE + ENTRY);
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    applyVloc(w, "/one");
    applyEmbedSync(w);
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ ok: true, origin: null, url: "https://site.example/one" });
    await tick();
    const h = w.history as { pushState(s: unknown, t: string, u?: string | null): void };
    h.pushState({}, "", "/two");
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("never emits an opaque engine route (hash-only move on a routeless document)", async () => {
    const { w, fire } = makeWin(ENGINE + ENTRY + "#top");
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    applyVloc(w); // no vpath: cur stays the opaque entry route
    applyEmbedSync(w);
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ ok: true, origin: "https://app.example", url: "https://site.example/one" });
    await tick();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);

    fire("popstate");
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });
});

describe("gate direction for the embedder messages", () => {
  it("zl:getEmbedder is page-facing, zl:embedderOrigin is host-only", () => {
    expect(PAGE_MESSAGES.has("zl:getEmbedder")).toBe(true);
    expect(PAGE_MESSAGES.has("zl:embedderOrigin")).toBe(false);
  });
});

describe("embedder popup routing", () => {
  afterEach(() => vi.unstubAllGlobals());
  function setup() {
    const { w } = makeWin(ENGINE + ENTRY);
    const parent = { postMessage: vi.fn() };
    const nativeOpen = vi.fn();
    const listeners: Record<string, (e: Event) => void> = {};
    w.parent = parent; w.open = nativeOpen;
    w.addEventListener = (t: string, fn: (e: Event) => void) => { listeners[t] = fn; };
    const { calls } = stubController();
    applyNavGuard(w, ENGINE + ENTRY, ENGINE);
    applyEmbedSync(w);
    const register = async (origin: string | null = "https://app.example") => {
      (calls[0][1][0] as MessagePort).postMessage({ ok: true, origin, url: "https://site.example/dir/page", clientId: "client-one" });
      await tick();
    };
    const open = w.open as (href?: string, target?: string, features?: string) => unknown;
    return { w, parent, nativeOpen, listeners, calls, register, open };
  }
  it("queues startup window.open and sends only to the registered parent", async () => {
    const e = setup();

    const facade = e.open("https://accounts.example/signin", "_blank", "noopener") as { name: string };
    expect(facade).toBeTruthy();

    expect(facade.name).toBe("");
    expect(e.nativeOpen).not.toHaveBeenCalled(); expect(e.parent.postMessage).not.toHaveBeenCalled();
    await e.register();
    expect(e.parent.postMessage).toHaveBeenCalledWith(
      { zl: "navigate", data: expect.objectContaining({ href: "https://accounts.example/signin", newTab: true, clientId: "client-one", name: "" }) }, "https://app.example");
    expect(e.nativeOpen).not.toHaveBeenCalled();
  });
  it("routes relative and blank window.open requests into host tabs", async () => {
    const e = setup(); await e.register(); e.open("../signin"); e.open();
    expect(e.parent.postMessage).toHaveBeenCalledWith(
      { zl: "navigate", data: expect.objectContaining({ href: "https://site.example/signin", newTab: true, clientId: "client-one", name: "" }) }, "https://app.example");
    expect(e.parent.postMessage).toHaveBeenCalledWith(
      { zl: "navigate", data: expect.objectContaining({ href: "", newTab: true, blank: true, clientId: "client-one" }) }, "https://app.example");
    expect(e.nativeOpen).not.toHaveBeenCalled();
  });
  it("decodes engine links and suppresses the click/auxclick pair", async () => {
    const e = setup(); await e.register();
    const anchor = { tagName: "A", href: ENGINE + "/__zl_nav__/abc", target: "_blank" };
    const click = new Event("click", { cancelable: true });
    Object.defineProperty(click, "target", { value: anchor }); e.listeners.click(click);
    const aux = new Event("auxclick", { cancelable: true });
    Object.defineProperties(aux, { target: { value: anchor }, button: { value: 1 } }); e.listeners.auxclick(aux);
    expect(click.defaultPrevented).toBe(true); expect(aux.defaultPrevented).toBe(true);
    const decodes = e.calls.filter(c => (c[0] as { type: string }).type === "zl:decodeRoutes");
    expect(decodes).toHaveLength(1);
    expect(decodes[0][0]).toEqual({ type: "zl:decodeRoutes", routes: [anchor.href] });
    (decodes[0][1][0] as MessagePort).postMessage({ ok: true, dests: ["https://accounts.example/login"] }); await tick();
    expect(e.parent.postMessage).toHaveBeenCalledWith(
      { zl: "navigate", data: expect.objectContaining({ href: "https://accounts.example/login", newTab: true, clientId: "client-one", name: "" }) }, "https://app.example");
    expect(e.nativeOpen).not.toHaveBeenCalled();
  });
  it("keeps a framed popup in the app when the worker reports no embedder", async () => {
    const e = setup(); e.open("https://site.example/next"); await e.register(null);
    expect(e.nativeOpen).not.toHaveBeenCalled();
    expect(e.parent.postMessage).toHaveBeenCalledWith(
      { zl: "navigate", data: { href: "https://site.example/next", newTab: true } }, "https://engine.host");
  });
});

describe("soft navigation through the Navigation API", () => {
  it("mirrors a page-intercepted navigation into the embedder url", async () => {
    const { w } = makeWin(ENGINE + "/");
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    const listeners: Record<string, Array<() => void>> = {};
    const nav = {
      currentEntry: { url: ENGINE + "/" },
      addEventListener(t: string, fn: () => void) {
        (listeners[t] ?? (listeners[t] = [])).push(fn);
      },
    };
    w.navigation = nav;
    applyEmbedSync(w);
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ ok: true, origin: "https://app.example", url: "https://site.example/" });
    await tick();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    nav.currentEntry.url = ENGINE + "/results?search_query=1oneam";
    for (const fn of listeners["currententrychange"] ?? []) fn();
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      {
        zl: "nav",
        data: {
          url: "https://site.example/results?search_query=1oneam",
          title: "Example Domain",
          clientId: "",
          favicon: "",
        },
      },
      "https://app.example",
    );
  });

  it("leaves engine routes and cross-origin entries to vloc", () => {
    const base = "https://site.example";
    expect(softNavUrl(ENGINE + "/__zl_navh__/TOKEN123/x", base, ENGINE)).toBeNull();
    expect(softNavUrl(ENGINE + "/p?q=1&zlNavh=TOKEN123", base, ENGINE)).toBeNull();
    expect(softNavUrl("https://other.host/x", base, ENGINE)).toBeNull();
    expect(softNavUrl("", base, ENGINE)).toBeNull();
    expect(softNavUrl(ENGINE + "/search?q=1#h", base, ENGINE)).toBe(base + "/search?q=1#h");
  });
});

function fakeStorage(map: Map<string, string>) {
  return {
    getItem: (k: string): string | null => map.get(k) ?? null,
    setItem: (k: string, v: string): void => {
      map.set(k, v);
    },
    removeItem: (k: string): void => {
      map.delete(k);
    },
  };
}

describe("replace navigations keep the shell stack honest", () => {
  it("carries replace:true on the first emit of a document that replaced the last one", async () => {
    const store = new Map<string, string>();
    const ss = fakeStorage(store);
    markNavReplace({ sessionStorage: ss }, true);
    const { w } = makeWin(ENGINE + "/?themeRefresh=1", ss);
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    applyEmbedSync(w);
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ ok: true, origin: "https://app.example", url: "https://site.example/?themeRefresh=1" });
    await tick();
    expect(parent.postMessage).toHaveBeenCalledWith(
      {
        zl: "nav",
        data: {
          url: "https://site.example/?themeRefresh=1",
          title: "Example Domain",
          clientId: "",
          favicon: "",
          replace: true,
        },
      },
      "https://app.example",
    );
  });

  it("tags a same-document replace move as replace", async () => {
    const store = new Map<string, string>();
    const ss = fakeStorage(store);
    const listeners: Record<string, Array<(e?: unknown) => void>> = {};
    const nav = {
      currentEntry: { url: ENGINE + "/" },
      addEventListener(t: string, fn: (e?: unknown) => void) {
        (listeners[t] ?? (listeners[t] = [])).push(fn);
      },
    };
    const { w } = makeWin(ENGINE + "/", ss);
    w.navigation = nav;
    const parent = { postMessage: vi.fn() };
    w.parent = parent;
    const { calls } = stubController();
    applyEmbedSync(w);
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ ok: true, origin: "https://app.example", url: "https://site.example/" });
    await tick();
    for (const fn of listeners["navigate"] ?? [])
      fn({ navigationType: "replace", destination: { url: ENGINE + "/?themeRefresh=1" } });
    nav.currentEntry.url = ENGINE + "/?themeRefresh=1";
    for (const fn of listeners["currententrychange"] ?? []) fn();
    const last = parent.postMessage.mock.lastCall?.[0] as { zl: string; data: { url: string; replace?: boolean } };
    expect(last.zl).toBe("nav");
    expect(last.data.url).toBe("https://site.example/?themeRefresh=1");
    expect(last.data.replace).toBe(true);
  });

  it("spends the marker once and lets a push clear it", () => {
    const store = new Map<string, string>();
    const ss = fakeStorage(store);
    const w = { sessionStorage: ss };
    markNavReplace(w, true);
    expect(takeNavReplace(w)).toBe(true);
    expect(takeNavReplace(w)).toBe(false);
    markNavReplace(w, true);
    markNavReplace(w, false);
    expect(takeNavReplace(w)).toBe(false);
  });

  it("leaves a stale marker unusable", () => {
    const store = new Map<string, string>();
    const ss = fakeStorage(store);
    ss.setItem("zl:navreplace", String(Date.now() - 60_000));
    expect(takeNavReplace({ sessionStorage: ss })).toBe(false);
  });
});



function railDoc(items: number, opts: { flexy?: boolean; heights?: number[] } = {}) {
  const flexy = opts.flexy !== false;
  const els = Array.from({ length: items }, (_v, i) => {
    const h = opts.heights ? opts.heights[i] : undefined;
    return h === undefined ? {} : { getBoundingClientRect: () => ({ height: h }) };
  });
  return {
    querySelector(sel: string): unknown {
      return sel === "ytd-watch-flexy" && flexy ? {} : null;
    },
    querySelectorAll(sel: string): ArrayLike<unknown> {
      return sel === "" ? [] : els;
    },
  };
}

const WATCH = "https://www.youtube.com/watch?v=UzOQYMdr7Zk";
const WATCH_KEY = "/watch?v=UzOQYMdr7Zk";

function railTries(map: Map<string, string>, prefix = ""): RailTries | null {
  const raw = map.get(prefix + "zl:railfix");
  return raw ? (JSON.parse(raw) as RailTries) : null;
}

function seedRail(n: number, ageMs: number): Map<string, string> {
  return new Map<string, string>([["zl:railfix", JSON.stringify({ k: WATCH_KEY, n, t: Date.now() - ageMs })]]);
}

async function armed(
  href: string,
  doc: ReturnType<typeof railDoc>,
  setWait: { seed?: Map<string, string>; prefix?: string; nav?: { currentEntry: { url: string }; addEventListener(t: string, fn: () => void): void } } = {},
) {
  const store = setWait.seed ?? new Map<string, string>();
  const ss = fakeStorage(store);
  const { w, fire } = makeWin(ENGINE + "/", ss);
  if (setWait.prefix) applyStorage(w, setWait.prefix);
  w.document = doc;
  if (setWait.nav) w.navigation = setWait.nav;
  let reloads = 0;
  (w.location as { reload?: () => void }).reload = () => {
    reloads += 1;
  };
  w.parent = { postMessage: vi.fn() };
  const { calls } = stubController();
  applyEmbedSync(w);
  const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
  port2.postMessage({ ok: true, origin: "https://app.example", url: href });
  await vi.advanceTimersByTimeAsync(50);
  return { w, store, count: () => reloads, fire, calls };
}

describe("a starved watch rail is redone as a document load", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls a watch page starved only when the secondary column holds no item", () => {
    expect(railStarved(railDoc(0))).toBe(true);
    expect(railStarved(railDoc(4))).toBe(false);
    expect(railStarved(railDoc(0, { flexy: false }))).toBe(false);
    expect(railStarved(null)).toBe(false);
    expect(railStarved(undefined)).toBe(false);
  });

  it("counts an item that takes no space as starved, not as drawn", () => {
    expect(railShape(railDoc(3, { heights: [180, 0, 0] }))).toMatchObject({ flexy: true, items: 3, visible: 1 });
    expect(railStarved(railDoc(3, { heights: [180, 0, 0] }))).toBe(false);
    expect(railShape(railDoc(3, { heights: [0, 0, 0] })).visible).toBe(0);
    expect(railStarved(railDoc(3, { heights: [0, 0, 0] }))).toBe(true);
    expect(railShape(railDoc(2)).visible).toBe(2);
  });

  it("keys on the video id, so a rewritten query string cannot disarm it", () => {
    expect(railWatchKey(WATCH)).toBe(WATCH_KEY);
    expect(railWatchKey(WATCH + "&list=RDUzOQYMdr7Zk&start_radio=1&pp=ygUJ")).toBe(WATCH_KEY);
    expect(railWatchKey("https://www.youtube.com/watch")).toBe("");
    expect(railWatchKey("https://www.youtube.com/results?search_query=1oneam")).toBe("");
    expect(railWatchKey("not a url")).toBe("");
  });

  it("counts attempts, expires them, and stops at the cap", () => {
    const k = WATCH_KEY;
    expect(railNext(null, k, 1_000)).toEqual({ act: "reload", next: { k, n: 1, t: 1_000 } });
    expect(railNext({ k, n: 1, t: 1_000 }, k, 2_000)).toEqual({ act: "reload", next: { k, n: 2, t: 2_000 } });
    expect(railNext({ k, n: 2, t: 1_000 }, k, 2_000)).toEqual({ act: "stop", next: { k, n: 2, t: 1_000 } });
    expect(railNext({ k, n: 2, t: 1_000 }, k, 201_000)).toEqual({ act: "reload", next: { k, n: 1, t: 201_000 } });
    expect(railNext({ k: "/watch?v=other", n: 2, t: 1_000 }, k, 2_000)).toEqual({ act: "reload", next: { k, n: 1, t: 2_000 } });
    expect(railNext(null, "", 1_000)).toEqual({ act: "stop", next: null });
  });

  it("counts the attempt before it reloads, and says the reload was a replace", async () => {
    vi.useFakeTimers();
    const { w, store, count } = await armed(WATCH, railDoc(0));
    expect(count()).toBe(0);
    expect(store.has("zl:railfix")).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(count()).toBe(0);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(count()).toBe(0);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(count()).toBe(1);
    expect(railTries(store)).toEqual({ k: WATCH_KEY, n: 1, t: expect.any(Number) });
    expect(takeNavReplace(w)).toBe(true);
    expect((w as { __zlSelfReload?: unknown }).__zlSelfReload).toBe(true);
  });

  it("stands down on a refused video instead of reloading it, and names the wall", async () => {
    vi.useFakeTimers();
    const { w, store, count, calls } = await armed(WATCH, railDoc(3, { heights: [0, 0, 0] }));
    (w as Record<string, unknown>).ytInitialPlayerResponse = {
      playabilityStatus: {
        status: "LOGIN_REQUIRED",
        reason: "Sign in to confirm you're not a bot",
        errorScreen: {
          playerErrorMessageRenderer: { subreason: { runs: [{ text: "This helps protect our community." }] } },
        },
      },
      videoDetails: { videoId: "UzOQYMdr7Zk" },
    };
    await vi.advanceTimersByTimeAsync(40_000);
    expect(count()).toBe(0);
    expect(store.has("zl:railfix")).toBe(false);
    const probes = calls.map(([m]) => m as Record<string, unknown>).filter((m) => m.type === "zl:railProbe");
    const walled = probes.find((m) => m.act === "walled");
    expect(walled).toBeTruthy();
    expect(String(walled && walled.why)).toContain("player-bot");
  });

  it("does not let a stale refusal condemn the next video", async () => {
    vi.useFakeTimers();
    const { w, count } = await armed(WATCH, railDoc(3, { heights: [0, 0, 0] }));
    (w as Record<string, unknown>).ytInitialPlayerResponse = {
      playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you're not a bot" },
      videoDetails: { videoId: "AAAAAAAAAAA" },
    };
    await vi.advanceTimersByTimeAsync(18_000);
    expect(count()).toBe(1);
  });

  it("leaves a watch page whose rail is drawn alone, and releases the key", async () => {
    vi.useFakeTimers();
    const { store, count } = await armed(WATCH, railDoc(6), { seed: seedRail(2, 0) });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count()).toBe(0);
    expect(store.has("zl:railfix")).toBe(false);
  });

  it("keeps its hands off every url that is not a watch page", async () => {
    vi.useFakeTimers();
    const { count } = await armed("https://www.youtube.com/results?search_query=1oneam", railDoc(0));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count()).toBe(0);
  });

  it("lets a reloaded document look once more, then stops", async () => {
    vi.useFakeTimers();
    const again = await armed(WATCH, railDoc(0), { seed: seedRail(1, 30_000) });
    await vi.advanceTimersByTimeAsync(18_000);
    expect(again.count()).toBe(1);
    expect(railTries(again.store)).toEqual({ k: WATCH_KEY, n: 2, t: expect.any(Number) });
    const done = await armed(WATCH, railDoc(0), { seed: seedRail(2, 0) });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(done.count()).toBe(0);
  });

  it("treats a record older than an episode as fresh, so a retry after a while still works", async () => {
    vi.useFakeTimers();
    const { store, count } = await armed(WATCH, railDoc(0), { seed: seedRail(2, 200_000) });
    await vi.advanceTimersByTimeAsync(18_000);
    expect(count()).toBe(1);
    expect(railTries(store)).toEqual({ k: WATCH_KEY, n: 1, t: expect.any(Number) });
  });

  it("gives up when the url moves on before the look", async () => {
    vi.useFakeTimers();
    const listeners: Record<string, Array<() => void>> = {};
    const nav = {
      currentEntry: { url: ENGINE + "/" },
      addEventListener(t: string, fn: () => void): void {
        (listeners[t] ?? (listeners[t] = [])).push(fn);
      },
    };
    const { count } = await armed(WATCH, railDoc(0), { nav });
    await vi.advanceTimersByTimeAsync(4_000);
    nav.currentEntry.url = ENGINE + "/results?search_query=1oneam";
    for (const fn of listeners["currententrychange"] ?? []) fn();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(count()).toBe(0);
  });
});


describe("embed sync engine storage composition", () => {
  it("keeps navigation markers through scoped storage", () => {
    const store = new Map<string, string>();
    const w = { sessionStorage: fakeStorage(store) };
    applyStorage(w, "p1:");
    markNavReplace(w, true);
    expect(store.has("p1:zl:navreplace")).toBe(true);
    expect(takeNavReplace(w)).toBe(true);
    expect(takeNavReplace(w)).toBe(false);
    expect(store.has("p1:zl:navreplace")).toBe(false);
  });

  it("continues rail attempts through scoped storage", async () => {
    vi.useFakeTimers();
    try {
      const seed = new Map<string, string>([["p1:zl:railfix", JSON.stringify({ k: WATCH_KEY, n: 1, t: Date.now() - 30_000 })]]);
      const run = await armed(WATCH, railDoc(0), { seed, prefix: "p1:" });
      await vi.advanceTimersByTimeAsync(18_000);
      expect(run.count()).toBe(1);
      expect(railTries(run.store, "p1:")).toEqual({ k: WATCH_KEY, n: 2, t: expect.any(Number) });
      expect(run.store.has("zl:railfix")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
