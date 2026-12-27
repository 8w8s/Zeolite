import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyVirtualOrigin } from "../bootstrap/vorigin";
import { mintChildProxy } from "../bootstrap/postmsg";
import { applyPostMessage } from "../bootstrap/postmsg";
import { PAGE_MESSAGES } from "../cpgate";

type Listener = (ev: unknown) => unknown;

function fakeWindow(origin = "https://engine.example") {
  const listeners = new Map<string, Listener[]>();
  const w: Record<string, unknown> = {
    location: { origin },
    addEventListener: (t: unknown, l: unknown) => {
      const k = String(t);
      const arr = listeners.get(k) ?? [];
      arr.push(l as Listener);
      listeners.set(k, arr);
    },
    removeEventListener: (t: unknown, l: unknown) => {
      const arr = listeners.get(String(t));
      if (!arr) return;
      const i = arr.indexOf(l as Listener);
      if (i >= 0) arr.splice(i, 1);
    },
  };
  return { w, listeners };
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

const mkSender = (vo: string | null) => {
  const sender: Record<string, unknown> = {};
  if (vo !== null) Object.defineProperty(sender, "__zlVO", { value: vo });
  return sender;
};

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("applyVirtualOrigin", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks the controller for the virtual origin and marks the window", async () => {
    const { w } = fakeWindow();
    const { calls } = stubController();
    applyVirtualOrigin(w);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({ type: "zl:getVirtualOrigin" });
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ vo: "https://site.example" });
    await tick();
    expect(w.__zlVO).toBe("https://site.example");
    expect(Object.keys(w)).not.toContain("__zlVO"); // non-enumerable
  });

  it("does not send the page URL or its query to the origin endpoint", () => {
    const { w } = fakeWindow();
    (w.location as Record<string, unknown>).href = "https://engine.example/j/route?secret=do-not-send";
    (w.location as Record<string, unknown>).pathname = "/j/route";
    const { calls } = stubController();
    applyVirtualOrigin(w);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({ type: "zl:getVirtualOrigin" });
    expect(JSON.stringify(calls[0][0])).not.toContain("do-not-send");
  });

  it("seeds __zlVO synchronously for /_/bscframe from parent and clears if SW answers null", async () => {
    const { w } = fakeWindow();
    (w.location as Record<string, unknown>).pathname = "/_/bscframe";
    w.parent = { __zlVO: "https://accounts.google.com" };
    const { calls } = stubController();
    applyVirtualOrigin(w);
    expect(w.__zlVO).toBe("https://accounts.google.com");
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ vo: null });
    await tick();
    expect("__zlVO" in w).toBe(false);
  });

  it("installs no marker for a null origin (fail closed)", async () => {
    const { w } = fakeWindow();
    const { calls } = stubController();
    applyVirtualOrigin(w);
    const port2 = (calls[0][1] as Array<{ postMessage: (m: unknown) => void }>)[0];
    port2.postMessage({ vo: null });
    await tick();
    expect("__zlVO" in w).toBe(false);
  });

  it("keeps a same-virtual-site marked sender's engine-origin event for addEventListener", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    const fwd = listeners.get("message")?.[0];
    expect(fwd).toBeDefined();
    expect(fwd).not.toBe(l); // the page's function is wrapped
    const ev = {
      origin: "https://engine.example",
      source: mkSender("https://site.example"),
      data: "x",
    };
    (fwd as Listener)(ev);
    expect(l).toHaveBeenCalledTimes(1);
    expect(l.mock.calls[0][0]).toBe(ev); // same event object
    expect((ev as { origin: unknown }).origin).toBe("https://engine.example");
  });

  it("leaves unmarked senders and foreign-origin events untouched", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    const fwd = listeners.get("message")?.[0] as Listener;
    const unmarked = { origin: "https://engine.example", source: mkSender(null) };
    fwd(unmarked);
    const foreign = { origin: "https://elsewhere.example", source: mkSender("https://site.example") };
    fwd(foreign);
    expect((unmarked as { origin: unknown }).origin).toBe("https://engine.example");
    expect((foreign as { origin: unknown }).origin).toBe("https://elsewhere.example");
    expect(l).toHaveBeenCalledTimes(2);
  });

  it("maps removeEventListener back to the wrapper", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    expect(listeners.get("message")).toHaveLength(1);
    (w.removeEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    expect(listeners.get("message")).toHaveLength(0);
  });

  it("re-labels and removes EventListener-object listeners like functions", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    const obj = { handleEvent: vi.fn((ev: unknown) => seen.push(ev)) };
    (w.addEventListener as unknown as (t: string, f: unknown) => void)("message", obj);
    const fwd = listeners.get("message")?.[0] as Listener;
    expect(fwd).toBeDefined();
    expect(fwd).not.toBe(obj); // the object is wrapped too
    const ev = {
      origin: "https://engine.example",
      source: mkSender("https://site.example"),
      data: "x",
    };
    (fwd as Listener)(ev);
    expect(obj.handleEvent).toHaveBeenCalledTimes(1);
    expect(obj.handleEvent.mock.calls[0][0]).toBe(ev); // same event object
    (w.removeEventListener as unknown as (t: string, f: unknown) => void)("message", obj);
    expect(listeners.get("message")).toHaveLength(0);
  });

  it("passes non-message registrations through unchanged", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("click", l);
    expect(listeners.get("click")?.[0]).toBe(l);
  });

  it("re-labels source for window.onmessage assignments, same-VO origin stays native", () => {
    const { w } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    const l = vi.fn();
    w.onmessage = l;
    const fwd = w.onmessage as Listener;
    expect(typeof fwd).toBe("function");
    const ev = {
      origin: "https://engine.example",
      source: mkSender("https://site.example"),
      data: "y",
    };
    fwd(ev);
    expect(l).toHaveBeenCalledTimes(1);
    expect((ev as { origin: unknown }).origin).toBe("https://engine.example");
  });

  it("installs nothing without a controller (honest absence)", () => {
    const { w, listeners } = fakeWindow();
    vi.stubGlobal("navigator", { serviceWorker: {} }); // controller absent
    applyVirtualOrigin(w);
    const l = vi.fn();
    (w.addEventListener as unknown as (t: string, f: Listener) => void)("message", l);
    expect(listeners.get("message")?.[0]).toBe(l); // original, not wrapped
  });

  it("zl:getVirtualOrigin is page-admissible", () => {
    expect(PAGE_MESSAGES.has("zl:getVirtualOrigin")).toBe(true);
    expect(PAGE_MESSAGES.has("zl:navHandle")).toBe(false);
  });

describe("applyVirtualOrigin (source identity)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("re-labels ev.source to the shared contentWindow proxy for a cached child", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    const child: Record<string, unknown> = {};
    Object.defineProperty(child, "__zlNativePM", {
      value: () => {},
      configurable: true,
    });
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "contentWindow", {
      get: () => child,
      configurable: true,
    });
    w.HTMLIFrameElement = { prototype: proto };
    w.postMessage = () => {};
    applyPostMessage(w);
    const proxy = (proto as Record<string, unknown>).contentWindow;
    expect(proxy).not.toBe(child);
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).toBe(proxy);
  });

  it("keeps the raw source for a sender the realm never read through contentWindow", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const stranger = {};
    const ev = { origin: "https://engine.example", source: stranger, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).toBe(stranger);
  });

  it("keeps the raw source for self-originated events", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const ev = { origin: "https://engine.example", source: w, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).toBe(w);
  });

  it("converges identity for a stashed frame child never read through contentWindow (race)", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    const child: Record<string, unknown> = { window: null };
    child.window = child;
    Object.defineProperty(child, "__zlNativePM", { value: () => {}, configurable: true });
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "contentWindow", {
      get: () => child,
      configurable: true,
    });
    w.HTMLIFrameElement = { prototype: proto };
    const frameEl = Object.create(proto) as Record<string, unknown>;
    w.document = {
      querySelectorAll: (sel: string) => (sel === "iframe,frame" ? [frameEl] : []),
    };
    w.postMessage = () => {};
    applyPostMessage(w);
    applyVirtualOrigin(w);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => {
        seen.push((ev as { source: unknown }).source);
      },
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect(seen[0]).not.toBe(child);
    const liveRead = frameEl.contentWindow;
    expect(seen[0]).toBe(liveRead);
  });
});
});

describe("window message wrapper identity and capture-aware removal", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reuses the wrapper on repeated adds and removes by capture variant", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    const add = w.addEventListener as unknown as (t: string, f: Listener, o?: unknown) => void;
    const rem = w.removeEventListener as unknown as (t: string, f: Listener, o?: unknown) => void;
    const l = (): unknown => undefined;
    add("message", l, false);
    const arr = () => (listeners.get("message") ?? []) as Listener[];
    const fB = arr()[0];
    add("message", l, false);
    expect(arr()[1]).toBe(fB);
    add("message", l, true);
    const fC = arr()[2];
    expect(fC).not.toBe(fB);
    rem("message", l, false);
    expect(arr()).toEqual([fB, fC]);
    rem("message", l, false);
    expect(arr()).toEqual([fC]);
    rem("message", l, true);
    expect(arr()).toEqual([]);
  });
});

describe("applyVirtualOrigin (ev.origin relabel for cross-virtual-site frames)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const setupFrame = (senderVo: string | null) => {
    const { w, listeners } = fakeWindow();
    stubController();
    const child: Record<string, unknown> = { window: null };
    child.window = child;
    Object.defineProperty(child, "__zlNativePM", { value: () => {}, configurable: true });
    if (senderVo !== null) Object.defineProperty(child, "__zlVO", { value: senderVo, configurable: true });
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "contentWindow", { get: () => child, configurable: true });
    w.HTMLIFrameElement = { prototype: proto };
    const frameEl = Object.create(proto) as Record<string, unknown>;
    w.document = {
      querySelectorAll: (sel: string) => (sel === "iframe,frame" ? [frameEl] : []),
    };
    w.postMessage = () => {};
    applyPostMessage(w);
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    return { w, listeners, child };
  };

  it("relabels ev.origin to the sender's virtual origin for a cross-virtual-site child frame", () => {
    const { w, listeners, child } = setupFrame("https://challenges.cloudflare.com");
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://challenges.cloudflare.com");
  });

  it("keeps the engine origin for a same-virtual-site child frame", () => {
    const { w, listeners, child } = setupFrame("https://site.example");
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://engine.example");
  });

  it("keeps the engine origin for a child frame without a marker", () => {
    const { w, listeners, child } = setupFrame(null);
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: child, data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://engine.example");
  });
});

describe("applyVirtualOrigin (origin relabel does not need the frame in the DOM)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("relabels a cross-virtual-site sender's origin even when the sender is not a DOM frame (closed shadow root)", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    applyVirtualOrigin(w);
    Object.defineProperty(w, "__zlVO", { value: "https://site.example", configurable: true });
    const seen: unknown[] = [];
    (w.addEventListener as unknown as (t: unknown, l: (ev: unknown) => void) => void)(
      "message",
      (ev) => seen.push(ev),
    );
    const ev = { origin: "https://engine.example", source: mkSender("https://challenges.cloudflare.com"), data: "x" };
    for (const l of listeners.get("message") ?? []) l(ev);
    expect((seen[0] as { origin: unknown }).origin).toBe("https://challenges.cloudflare.com");
  });
});

describe("virtual origin listener shim surface", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("installs the message wrappers on the window prototype, not the instance", () => {
    stubController();
    const proto: Record<string, unknown> = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const w: Record<string, unknown> = Object.create(proto);
    w.location = { origin: "https://engine.example" };
    w.window = w;
    applyVirtualOrigin(w);
    expect(Object.prototype.hasOwnProperty.call(w, "addEventListener")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(w, "removeEventListener")).toBe(false);
    expect((proto.addEventListener as { name?: string }).name).toBe("addEventListener");
    expect((proto.removeEventListener as { name?: string }).name).toBe("removeEventListener");
  });

  it("still shadows through the prototype for a real lookup", () => {
    stubController();
    const seen: string[] = [];
    const proto: Record<string, unknown> = {
      addEventListener: (t: unknown) => {
        seen.push(String(t));
      },
      removeEventListener: () => {},
    };
    const w: Record<string, unknown> = Object.create(proto);
    w.location = { origin: "https://engine.example" };
    w.window = w;
    applyVirtualOrigin(w);
    (w.addEventListener as (t: string, f: unknown) => void)("message", () => {});
    expect(seen).toContain("message");
  });
});

describe("virtual origin listener shim presents as native", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses svo (not voRoute) for bootstrapped cross-origin frames even when voRoute is cached", async () => {
    const { w, listeners } = fakeWindow("https://engine.example");
    const swListeners: Listener[] = [];
    const { calls } = stubController();
    (navigator.serviceWorker as unknown as Record<string, unknown>).addEventListener = (_t: string, f: Listener) => {
      swListeners.push(f);
    };
    applyVirtualOrigin(w);
    const port = (calls[0][1] as MessagePort[])[0];
    port.postMessage({ vo: "https://www.google.com" });
    await tick();

    const href = "https://engine.example/u/0/widget/app";
    for (const f of swListeners) {
      f({ data: { type: "zl:frameVO", keys: [href], vo: "https://ogs.google.com", voRoute: "https://engine.example/j/ENCODED" } });
    }

    const seen: string[] = [];
    (w.addEventListener as (t: string, f: Listener) => void)("message", (ev) => {
      seen.push(String((ev as { origin: string }).origin));
    });

    // Bootstrapped child (has __zl) gets clean virtual origin, not /j/ route.
    const bootSender: Record<string, unknown> = { __zl: {}, location: { href } };
    for (const l of listeners.get("message") ?? []) {
      l({ origin: "https://engine.example", source: bootSender });
    }
    expect(seen[0]).toBe("https://ogs.google.com");

    // Verbatim (unbootstrapped) challenge frame still gets voRoute.
    const rawSender: Record<string, unknown> = { location: { href } };
    for (const l of listeners.get("message") ?? []) {
      l({ origin: "https://engine.example", source: rawSender });
    }
    expect(seen[1]).toBe("https://engine.example/j/ENCODED");
  });

  it("uses svo (not voRoute) for verbatim Turnstile frames (challenges.cloudflare.com)", async () => {
    const { w, listeners } = fakeWindow("https://engine.example");
    const swListeners: Listener[] = [];
    const { calls } = stubController();
    (navigator.serviceWorker as unknown as Record<string, unknown>).addEventListener = (_t: string, f: Listener) => {
      swListeners.push(f);
    };
    applyVirtualOrigin(w);
    const port = (calls[0][1] as MessagePort[])[0];
    port.postMessage({ vo: "https://site.example" });
    await tick();

    const href = "https://engine.example/zl/TURNSTILE_FRAME";
    for (const f of swListeners) {
      f({
        data: {
          type: "zl:frameVO",
          keys: [href],
          vo: "https://challenges.cloudflare.com",
          voRoute: "https://engine.example/zl/ENCODED_CF",
        },
      });
    }

    const seen: string[] = [];
    (w.addEventListener as (t: string, f: Listener) => void)("message", (ev) => {
      seen.push(String((ev as { origin: string }).origin));
    });

    const rawTurnstile: Record<string, unknown> = { location: { href } };
    for (const l of listeners.get("message") ?? []) {
      l({ origin: "https://engine.example", source: rawTurnstile });
    }
    expect(seen[0]).toBe("https://challenges.cloudflare.com");
  });

  it("stringifies as native code with the native arity", () => {
    stubController();
    const proto: Record<string, unknown> = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const w: Record<string, unknown> = Object.create(proto);
    w.location = { origin: "https://engine.example" };
    w.window = w;
    applyVirtualOrigin(w);
    const add = proto.addEventListener as (...a: unknown[]) => unknown;
    expect(Function.prototype.toString.call(add)).toContain("[native code]");
    expect(add.length).toBe(2);
    expect(add.name).toBe("addEventListener");
  });

  it("keeps child window.postMessage untouched when parent-side proxy handles message source", () => {
    const { w, listeners } = fakeWindow();
    stubController();
    const nativePm = () => {};
    const eng = (w.location as { origin: string }).origin;
    const child: Record<string, unknown> = {
      location: { origin: eng, href: eng + "/cdn-cgi/challenge-platform/h/g/turnstile/flexible" },
      parent: w,
      postMessage: nativePm,
    };
    child.window = child;
    applyVirtualOrigin(w);
    const seen: Array<{ source: unknown }> = [];
    (w.addEventListener as (t: string, fn: (ev: unknown) => void) => void)("message", (ev) => {
      seen.push(ev as { source: unknown });
    });
    const ev = { origin: eng, source: child, data: "hi" };
    for (const fn of listeners.get("message") ?? []) fn(ev);
    expect(child.postMessage).toBe(nativePm);
    expect(seen[0]?.source).not.toBe(child);
  });

  it("relabels e.source to matching child proxy on first message and retry when ownPm stamps source === w", async () => {
    const { w, listeners } = fakeWindow("https://engine.example");
    const swListeners: Listener[] = [];
    const { calls } = stubController();
    (navigator.serviceWorker as unknown as Record<string, unknown>).addEventListener = (_t: string, f: Listener) => {
      swListeners.push(f);
    };
    applyVirtualOrigin(w);
    const port = (calls[0][1] as MessagePort[])[0];
    port.postMessage({ vo: "https://site.example" });
    await tick();

    const eng = "https://engine.example";
    const href1 = eng + "/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch1/flexible?lang=auto";
    const href2 = eng + "/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch2/flexible?lang=auto";
    const child1: Record<string, unknown> = { location: { origin: eng, href: href1 }, postMessage: () => {} };
    const child2: Record<string, unknown> = { location: { origin: eng, href: href2 }, postMessage: () => {} };
    w[0] = child1;
    w.length = 1;

    for (const f of swListeners) {
      f({ data: { type: "zl:frameVO", keys: [href1], vo: "https://challenges.cloudflare.com" } });
    }

    const seen: Array<{ origin: unknown; source: unknown }> = [];
    (w.addEventListener as (t: string, f: Listener) => void)("message", (ev) => {
      const m = ev as { origin: unknown; source: unknown };
      seen.push({ origin: m.origin, source: m.source });
    });

    // First message arrives with source === w BEFORE iframe.contentWindow is ever read
    for (const l of listeners.get("message") ?? []) {
      l({ origin: eng, source: w, data: { event: "init" } });
    }
    expect(seen[0]?.origin).toBe("https://challenges.cloudflare.com");
    expect(seen[0]?.source).toBe(mintChildProxy(eng, child1));

    // Retry replaces iframe with child2; next message must match child2, not stale child1
    w[0] = child2;
    for (const f of swListeners) {
      f({ data: { type: "zl:frameVO", keys: [href2], vo: "https://challenges.cloudflare.com" } });
    }
    for (const l of listeners.get("message") ?? []) {
      l({ origin: eng, source: w, data: { event: "init" } });
    }
    expect(seen[1]?.origin).toBe("https://challenges.cloudflare.com");
    expect(seen[1]?.source).toBe(mintChildProxy(eng, child2));
    expect(seen[1]?.source).not.toBe(seen[0]?.source);
  });

  it("still receives zl:frameVO after applyRelay installs swShimApply message filter", async () => {
    const { applyRelay } = await import("../bootstrap/relay");
    const eng = "https://engine.example";
    const { w, listeners } = fakeWindow(eng);
    w.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    const swListeners: Listener[] = [];
    const postCalls: Array<[unknown, unknown[]]> = [];
    const realSw: Record<string, unknown> = {
      controller: {
        postMessage: (m: unknown, tr?: unknown[]) => { postCalls.push([m, tr ?? []]); },
      },
      addEventListener: (_t: string, f: Listener) => { swListeners.push(f); },
      removeEventListener: () => {},
    };
    vi.stubGlobal("navigator", { serviceWorker: realSw });
    vi.stubGlobal("addEventListener", () => {});

    applyRelay(w, "siteTok", eng + "/j/page");
    applyVirtualOrigin(w);

    const voCall = postCalls.find(([m]) => (m as { type?: string })?.type === "zl:getVirtualOrigin");
    expect(voCall).toBeDefined();
    ((voCall![1] as MessagePort[])[0]).postMessage({ vo: "https://demo.turnstile.workers.dev" });
    await tick();

    const href = eng + "/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch/w/1x00/light";
    for (const f of swListeners) {
      f({ data: { type: "zl:frameVO", keys: [href], vo: "https://challenges.cloudflare.com" } });
    }

    const seen: unknown[] = [];
    (w.addEventListener as (t: string, f: Listener) => void)("message", (ev) => {
      seen.push((ev as { origin: unknown }).origin);
    });
    const rawTurnstile: Record<string, unknown> = { location: { href } };
    for (const l of listeners.get("message") ?? []) {
      l({ origin: eng, source: rawTurnstile });
    }
    expect(seen[0]).toBe("https://challenges.cloudflare.com");
  });
});
