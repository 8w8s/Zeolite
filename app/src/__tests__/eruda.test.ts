import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async () =>
      new Response("mock", { headers: { "content-type": "text/plain" } }),
  },
  altConfigured: () => false,
  altRegister: () => {},
  altEndpoint: () => null,
  altWispFetch: async () => {
    throw new Error("no alt transport in test");
  },
  canReplayAfterFailure: () => false,
}));

vi.mock("../ws-runtime", () => ({
  wsBridge: {
    open: () => {},
    closeAll: () => {},
  },
}));

vi.mock("../transform", () => ({
  initTransform: () => {},
  prewarmRewriter: async () => {},
  rewriter: async () => {
    throw new Error("no rewriter in test");
  },
  workerPrelude: async () => "",
  isHtml: (resp: Response) => (resp.headers.get("content-type") ?? "").includes("text/html"),
  isCss: (resp: Response) => (resp.headers.get("content-type") ?? "").includes("text/css"),
  isJs: (resp: Response) => {
    const ct = resp.headers.get("content-type") ?? "";
    return ct.includes("javascript") || ct.includes("ecmascript");
  },
  JS_BODY_CAP: 2 * 1024 * 1024,
  rawFrom: (_head: unknown, reader: ReadableStreamDefaultReader<Uint8Array>) =>
    new ReadableStream<Uint8Array>({
      async start(c) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) c.enqueue(value);
        }
        c.close();
      },
    }),
  rewriteStream: (body: ReadableStream<Uint8Array>) => body,
  cssRewriteStream: (body: ReadableStream<Uint8Array>) => body,
  rewriteJsBody: async (js: string) => js,
  boundedBody: async (body: ReadableStream<Uint8Array> | null) => ({
    over: false, head: null, rest: null, bytes: new Uint8Array(0), body,
  }),
  passthroughStream: (head: Uint8Array | null, h: Uint8Array | null, rest: ReadableStream<Uint8Array> | null) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        if (head) c.enqueue(head);
        if (h) c.enqueue(h);
        void rest;
        c.close();
      },
    }),
  scriptPinsOrigins: async () => false,
}));


import { applyEruda } from "../bootstrap/eruda";
import { erudaResetForTests, erudaToggle } from "../eruda";
import { CORE_CONTROL_TYPES } from "../control";

const ORIGIN = "https://w.example.org";
const PANE_URL = ORIGIN + "/j/someRoute";
const ERUDA_SRC = "/*! eruda v3.4.1 */ window.eruda={init(){},toggle(){}};";

interface FakeClient {
  id: string;
  url: string;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
}

function fakePane(handler: (msg: Record<string, unknown>, port: { postMessage: (d: unknown) => void }) => unknown): FakeClient {
  const client: FakeClient = {
    id: "client-a",
    url: PANE_URL,
    postMessage(msg, transfer) {
      const m = msg as Record<string, unknown>;
      const port = (transfer && transfer[0]) as unknown as { postMessage: (d: unknown) => void };
      const ans = handler(m, port);
      if (ans !== undefined && ans !== null) port.postMessage(ans);
    },
  };
  return client;
}

function setSelf(clients: { get?: unknown; matchAll?: unknown }): void {
  (globalThis as unknown as { self: unknown }).self = {
    location: { origin: ORIGIN, href: ORIGIN + "/zlsw/sw.js" },
    clients,
  };
}

describe("engine half: zl:eruda relay", () => {
  beforeEach(() => {
    erudaResetForTests();
    setSelf({ get: vi.fn(async () => null), matchAll: vi.fn(async () => []) });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(ERUDA_SRC, { status: 200 })));
  });
  afterEach(() => {
    erudaResetForTests();
    vi.unstubAllGlobals();
  });

  it("is registered in CORE_CONTROL_TYPES", () => {
    expect(CORE_CONTROL_TYPES.has("zl:eruda")).toBe(true);
  });

  it("ships the eruda code to the client resolved by url and returns its reply", async () => {
    const pane = fakePane((m) => {
      if (m.type === "zl:erudaCtl") {
        expect(m.code).toBe(ERUDA_SRC);
        return { ok: true, state: "loaded" };
      }
      return null;
    });
    setSelf({ matchAll: vi.fn(async () => [pane] as unknown as Client[]) });
    const r = await erudaToggle("", PANE_URL, 500);
    expect(r).toEqual({ ok: true, state: "loaded" });
  });

  it("resolves by clientId through clients.get and refuses host pages", async () => {
    const hostPage: FakeClient = { id: "host-1", url: ORIGIN + "/devtools.html", postMessage: () => {} };
    const get = vi.fn(async (id: string) => (id === "host-1" ? (hostPage as unknown as Client) : null));
    setSelf({ get });
    expect(await erudaToggle("host-1", "", 500)).toEqual({ ok: false, error: "no live proxied client for the target" });
    const pane = fakePane(() => ({ ok: true, state: "toggled" }));
    get.mockResolvedValue(pane as unknown as Client);
    expect(await erudaToggle("client-a", "", 500)).toEqual({ ok: true, state: "toggled" });
  });

  it("refuses a cross-origin url, answers timeout when the page stays silent, and fails when eruda.js is missing", async () => {
    setSelf({ matchAll: vi.fn(async () => [] as unknown as Client[]) });
    expect(await erudaToggle("", "https://evil.example/j/x", 200)).toEqual({ ok: false, error: "no live proxied client for the target" });
    const silent = fakePane(() => null);
    setSelf({ matchAll: vi.fn(async () => [silent] as unknown as Client[]) });
    const r = await erudaToggle("", "", 120);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("did not answer");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    erudaResetForTests();
    expect(await erudaToggle("", "", 200)).toEqual({ ok: false, error: "eruda.js unavailable on the engine origin" });
  });

  it("retries the bundle fetch after a miss instead of caching it for the worker lifetime", async () => {
    const pane = fakePane(() => ({ ok: true, state: "loaded" }));
    setSelf({ matchAll: vi.fn(async () => [pane] as unknown as Client[]) });
    // the worker comes up against a half published build
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    expect(await erudaToggle("", "", 200)).toEqual({ ok: false, error: "eruda.js unavailable on the engine origin" });
    // the artifact lands later: the same worker has to heal, not stay broken
    vi.stubGlobal("fetch", vi.fn(async () => new Response(ERUDA_SRC, { status: 200 })));
    expect((await erudaToggle("", "", 500)).state).toBe("loaded");
  });

  it("falls back to the single live proxied page when no target is given", async () => {
    const pane = fakePane(() => ({ ok: true, state: "loaded" }));
    setSelf({ matchAll: vi.fn(async () => [pane] as unknown as Client[]) });
    expect((await erudaToggle("", "", 500)).state).toBe("loaded");
  });
});

describe("page half: bootstrap eruda shim", () => {
  interface FakePort { posted: unknown[]; postMessage(d: unknown): void }
  function makePort(): FakePort {
    const p: FakePort = { posted: [], postMessage(d) { p.posted.push(d); } };
    return p;
  }
  interface Realm {
    w: Record<string, unknown>;
    listener: (ev: MessageEvent) => void;
    scripts: Array<Record<string, unknown>>;
    controller: unknown;
  }
  function makeRealm(opts?: { evalThrows?: boolean }): Realm {
    const controller = { id: "ctl" };
    const listeners: Array<(ev: MessageEvent) => void> = [];
    const scripts: Array<Record<string, unknown>> = [];
    const head = {
      appendChild(c: unknown): void {
        scripts.push(c as Record<string, unknown>);
      },
    };
    const w: Record<string, unknown> = {
      navigator: {
        serviceWorker: {
          controller,
          addEventListener: (_t: string, f: (ev: MessageEvent) => void) => {
            listeners.push(f);
          },
        },
      },
      document: {
        head,
        createElement: () => {
          const s: Record<string, unknown> = { attrs: {} as Record<string, string> };
          s.setAttribute = (n: string, v: string): void => {
            (s.attrs as Record<string, string>)[n] = v;
          };
          return s;
        },
        querySelector: () => null,
      },
      location: { href: PANE_URL, origin: ORIGIN },
      setTimeout: (f: () => void, _ms: number) => setTimeout(f, 0),
      clearTimeout: (t: unknown) => clearTimeout(t as Parameters<typeof clearTimeout>[0]),
    };
    if (opts?.evalThrows) w.eval = () => { throw new Error("CSP"); };
    else w.eval = (code: string) => { (w as { evaled?: string }).evaled = code; w.eruda = { init: () => { (w as { inited?: boolean }).inited = true; }, toggle: () => {} }; };
    applyEruda(w);
    return { w, listener: listeners[0], scripts, controller };
  }
  function fire(r: Realm, data: unknown, from: unknown, port?: FakePort): void {
    r.listener({
      source: from,
      data,
      ports: port ? [port as unknown as MessagePort] : [],
    } as unknown as MessageEvent);
  }

  it("ignores messages that are not from the controller or not erudaCtl", () => {
    const r = makeRealm();
    const port = makePort();
    fire(r, { type: "zl:erudaCtl", code: ERUDA_SRC }, { id: "not-ctl" }, port);
    fire(r, { type: "zl:other" }, r.controller, port);
    expect(port.posted).toEqual([]);
    expect((r.w as { evaled?: string }).evaled).toBeUndefined();
  });

  it("toggles when eruda is already present", () => {
    const r = makeRealm();
    let toggled = 0;
    r.w.eruda = { toggle: () => { toggled += 1; }, init: () => {} };
    const port = makePort();
    fire(r, { type: "zl:erudaCtl", code: ERUDA_SRC }, r.controller, port);
    expect(toggled).toBe(1);
    expect(port.posted).toEqual([{ ok: true, state: "toggled" }]);
    expect((r.w as { evaled?: string }).evaled).toBeUndefined();
  });

  it("evals the shipped code, inits on register and reports loaded", () => {
    const r = makeRealm();
    const port = makePort();
    fire(r, { type: "zl:erudaCtl", code: ERUDA_SRC }, r.controller, port);
    expect((r.w as { evaled?: string }).evaled).toBe(ERUDA_SRC);
    expect((r.w as { inited?: boolean }).inited).toBe(true);
    expect(port.posted).toEqual([{ ok: true, state: "loaded" }]);
    expect(r.scripts).toEqual([]);
  });

  it("falls back to an inline script when eval is blocked, and reports loaded", () => {
    const r = makeRealm({ evalThrows: true });
    const port = makePort();
    fire(r, { type: "zl:erudaCtl", code: ERUDA_SRC }, r.controller, port);
    expect(r.scripts.length).toBe(1);
    const s = r.scripts[0] as { attrs: Record<string, string>; textContent: string; onload: (() => void) | null };
    expect(s.attrs["data-zl-eruda"]).toBe("1");
    expect(s.textContent).toBe(ERUDA_SRC);
    r.w.eruda = { init: () => { (r.w as { inited?: boolean }).inited = true; } };
    s.onload!();
    expect((r.w as { inited?: boolean }).inited).toBe(true);
    expect(port.posted).toEqual([{ ok: true, state: "loaded" }]);
  });

  it("reports failure when the inline script is blocked (CSP)", () => {
    const r = makeRealm({ evalThrows: true });
    const port = makePort();
    fire(r, { type: "zl:erudaCtl", code: ERUDA_SRC }, r.controller, port);
    const s = r.scripts[0] as { onerror: (() => void) | null };
    s.onerror!();
    expect(port.posted.length).toBe(1);
    expect((port.posted[0] as { ok: boolean }).ok).toBe(false);
  });

  it("errors when the message carries no code", () => {
    const r = makeRealm();
    const port = makePort();
    fire(r, { type: "zl:erudaCtl" }, r.controller, port);
    expect(port.posted).toEqual([{ ok: false, error: "no eruda code in zl:erudaCtl" }]);
  });
});
