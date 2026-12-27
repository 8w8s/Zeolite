import { describe, expect, it } from "vitest";
import { applyPostMessage, applySenderShim, childProxyByFrame, childProxyOf, hookSubcontext, isChallengePath, mintChildProxy, patchRawChildPm } from "../bootstrap/postmsg";

const ENGINE = "https://engine.example";

function realm(): Record<string, any> {
  const w: Record<string, any> = {
    location: { origin: ENGINE, href: ENGINE + "/" },
    postMessage: () => {},
    addEventListener: () => {},
  };
  w.window = w;
  w.parent = w;
  return w;
}

function pendingRealm() {
  const parent = realm();
  parent.__zlVO = "https://site.example";
  parent.__ZL = { locationOrigin: "virtual" };
  parent.__zlRG = (x: string) => x;
  parent.__zlSwCtl = { postMessage: () => {} };
  const child = realm();
  child.location = { origin: ENGINE, href: "about:blank" };
  child.parent = parent;
  child.navigator = { serviceWorker: { controller: null, addEventListener: () => {} } };
  child.Navigator = { prototype: { serviceWorker: {} } };
  const src = ENGINE + "/j/pending-child";
  const frame = {
    src,
    srcdoc: "",
    getAttribute: (name: string) => name === "src" ? src : null,
  };
  Object.defineProperty(child, "frameElement", { value: frame, configurable: true });
  const proto: Record<string, any> = {};
  Object.defineProperty(proto, "contentWindow", { get() { return child; }, configurable: true });
  parent.HTMLIFrameElement = { prototype: proto };
  return { parent, child, proto };
}

function looksNative(fn: any): void {
  expect(Function.prototype.toString.call(fn)).toContain("[native code]");
  expect(Function.prototype.toString.call(fn)).not.toContain("__zl");
  expect(fn.name).toBe("postMessage");
  expect(fn.length).toBe(1);
}

describe("postMessage wrappers present as native", () => {
  it("window.postMessage keeps name, arity and string form", () => {
    const w = realm();
    applyPostMessage(w);
    looksNative(w.postMessage);
  });

  it("a raw child window reads the same way", () => {
    const c = realm();
    patchRawChildPm(c, ENGINE);
    looksNative(c.postMessage);
  });

  it("a child proxy hands out one stable native-looking sender", () => {
    const c = realm();
    const px = mintChildProxy(ENGINE, c)!;
    expect(px).toBeTruthy();
    looksNative(px.postMessage);
    expect(px.postMessage).toBe(px.postMessage);
    expect(Object.getOwnPropertyDescriptor(px, "postMessage")?.value).toBe(px.postMessage);
  });

  it("parent proxy getOwnPropertyDescriptor matches the shimmed postMessage", () => {
    const parent = realm();
    applyPostMessage(parent);
    const child = realm();
    child.parent = parent;
    applySenderShim(child);
    const desc = Object.getOwnPropertyDescriptor(child.parent, "postMessage");
    expect(desc?.value).toBe(child.parent.postMessage);
    expect(desc?.value).not.toBe(parent.postMessage);
  });

  it("proxy getOwnPropertyDescriptor respects non-configurable non-writable targets", () => {
    const c = realm();
    const fixed = () => {};
    Object.defineProperty(c, "postMessage", { value: fixed, writable: false, enumerable: true, configurable: false });
    const px = mintChildProxy(ENGINE, c)!;
    expect(Object.getOwnPropertyDescriptor(px, "postMessage")?.value).toBe(fixed);
  });

  it("skips hookSubcontext on /cdn-cgi/challenge-platform/ child frames", () => {
    const parent = realm();
    parent.__zlVO = "https://site.example";
    parent.__zlRG = (x: string) => x;
    const cfChild = realm();
    cfChild.location = { origin: ENGINE, href: ENGINE + "/cdn-cgi/challenge-platform/h/g/turnstile/flexible?lang=auto" };
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", { get() { return cfChild; }, configurable: true });
    parent.HTMLIFrameElement = { prototype: proto };
    applyPostMessage(parent);
    const el = Object.create(proto);
    const px = el.contentWindow;
    expect(px).toBeTruthy();
    expect("__zlVO" in cfChild).toBe(false);
    expect("__zl" in cfChild).toBe(false);
    expect("__zlRG" in cfChild).toBe(false);
    expect(isChallengePath(cfChild.location.href)).toBe(true);
    expect(isChallengePath(ENGINE + "/welcome")).toBe(false);
  });

  it("skips hookSubcontext on verbatim firewall-spliced child frames", () => {
    const parent = realm();
    parent.__zlVO = "https://site.example";
    parent.__zlRG = (x: string) => x;
    const child = realm();
    child.location = { origin: ENGINE, href: ENGINE + "/check/captcha/challenge/managed" };
    Object.defineProperty(child, Symbol.for("__zlVerbatim"), { value: 1, configurable: true });
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", { get() { return child; }, configurable: true });
    parent.HTMLIFrameElement = { prototype: proto };
    applyPostMessage(parent);
    const el = Object.create(proto);
    expect(el.contentWindow).toBeTruthy();
    expect("__zlVO" in child).toBe(false);
    expect("__zl" in child).toBe(false);
    expect("__zlRG" in child).toBe(false);
  });

  it("keeps childProxyOf identity after iframe navigation wipes __zlCP", () => {
    const child = realm();
    const px = mintChildProxy(ENGINE, child);
    expect(px).toBeTruthy();
    delete child.__zlCP;
    expect(childProxyOf(child, ENGINE)).toBe(px);
  });

  it("mints and matches child proxy for closed-shadow-DOM child on first message", () => {
    const parent = realm();
    parent.document = { querySelectorAll: () => [] };
    const child = realm();
    child.parent = parent;
    const fromMessage = childProxyByFrame(parent, ENGINE, child);
    expect(fromMessage).toBeTruthy();
    const fromGetter = mintChildProxy(ENGINE, child);
    expect(fromGetter).toBe(fromMessage);
  });

  it("virtualizes postMessage and MessageEvent.origin on about:blank subcontexts under virtual origin", () => {
    const parent = realm();
    parent.__zlVO = "https://site.example";
    parent.__ZL = { locationOrigin: "virtual" };
    parent.__zlRG = (x: string) => x;
    const listeners: Array<(ev: any) => void> = [];
    const sent: unknown[][] = [];
    const child = realm();
    child.location = { origin: ENGINE, href: "about:blank" };
    child.parent = parent;
    child.postMessage = (...a: unknown[]) => { sent.push(a); };
    child.addEventListener = (t: string, fn: (ev: any) => void) => { if (t === "message") listeners.push(fn); };
    child.removeEventListener = () => {};
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", { get() { return child; }, configurable: true });
    parent.HTMLIFrameElement = { prototype: proto };
    applyPostMessage(parent);
    const el = Object.create(proto);
    void el.contentWindow;
    child.postMessage({ ok: 1 }, "https://site.example");
    expect(sent).toEqual([[{ ok: 1 }, ENGINE]]);
    let seenOrigin = "";
    child.addEventListener("message", (ev: { origin: string }) => { seenOrigin = ev.origin; });
    listeners[0]({ origin: ENGINE, data: "hi" });
    expect(seenOrigin).toBe("https://site.example");
  });

  it("leaves a pending engine-route subcontext to its own bootstrap", () => {
    const { parent, child } = pendingRealm();
    applyPostMessage(parent);

    hookSubcontext(parent, child);

    expect("__zlVO" in child).toBe(false);
    expect("__zlSwCtl" in child).toBe(false);
    expect(child.__zlNativePM).toBeUndefined();
  });

  it("returns a pending engine-route contentWindow without parent hooks", () => {
    const { parent, child, proto } = pendingRealm();
    applyPostMessage(parent);

    expect(proto.contentWindow).toBe(child);
    expect(childProxyOf(child, ENGINE)).toBeUndefined();
    expect("__zlSwCtl" in child).toBe(false);
  });

  it("preserves constructors and static methods (Object.getOwnPropertyNames, Array.from) on child window proxies", () => {
    const child = realm();
    child.Object = Object;
    child.Array = Array;
    const px = mintChildProxy(ENGINE, child)!;
    expect(px.Object).toBe(Object);
    expect(typeof px.Object.getOwnPropertyNames).toBe("function");
    expect(px.Object.getOwnPropertyNames({ a: 1 })).toEqual(["a"]);
    expect(px.Array.from([1, 2])).toEqual([1, 2]);
  });

  it("installs child-realm parentPx and relabels ev.source on about:srcdoc subcontexts", () => {
    const parent = realm();
    parent.__zlVO = "https://trycap.dev";
    parent.__ZL = { locationOrigin: "virtual" };
    parent.__zlRG = (x: string) => x;
    let activeRealm: unknown = null;
    const parentReceived: Array<{ args: unknown[]; realm: unknown }> = [];
    parent.postMessage = (...a: unknown[]) => { parentReceived.push({ args: a, realm: activeRealm }); };
    const listeners: Array<(ev: any) => void> = [];
    const child = realm();
    child.location = { origin: ENGINE, href: "about:srcdoc" };
    child.parent = parent;
    child.Function = (...args: string[]) => {
      const fn = new Function(...args);
      return (...callArgs: unknown[]) => {
        const prev = activeRealm;
        activeRealm = child;
        try { return fn(...callArgs); } finally { activeRealm = prev; }
      };
    };
    child.addEventListener = (t: string, fn: (ev: any) => void) => { if (t === "message") listeners.push(fn); };
    child.removeEventListener = () => {};
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", { get() { return child; }, configurable: true });
    parent.HTMLIFrameElement = { prototype: proto };
    applyPostMessage(parent);
    const el = Object.create(proto);
    void el.contentWindow;
    expect(child.parent).not.toBe(parent);
    child.parent.postMessage({ type: "cap:ready" }, "*");
    expect(parentReceived.length).toBe(1);
    expect(parentReceived[0].realm).toBe(child);
    let seenSource: unknown = null;
    child.addEventListener("message", (ev: { source: unknown }) => { seenSource = ev.source; });
    listeners[0]({ origin: ENGINE, source: parent, data: { type: "cap:finalize" } });
    expect(seenSource).toBe(child.parent);
  });

  it("uses parent real origin and child realm invocation for about:blank subcontexts with null location.origin", () => {
    const parent = realm();
    parent.__zlVO = "https://site.example";
    parent.__ZL = { locationOrigin: "virtual" };
    parent.__zlRG = (x: string) => x;
    const parentSent: unknown[][] = [];
    parent.postMessage = (...a: unknown[]) => { parentSent.push(a); };
    const listeners: Array<(ev: any) => void> = [];
    const child = realm();
    child.location = { origin: "null", href: "about:blank" };
    child.parent = parent;
    let invokedInChild = false;
    child.Function = (...fnArgs: string[]) => {
      const compiled = new Function(...fnArgs);
      return (...callArgs: unknown[]) => {
        invokedInChild = true;
        return compiled(...callArgs);
      };
    };
    child.addEventListener = (t: string, fn: (ev: any) => void) => { if (t === "message") listeners.push(fn); };
    child.removeEventListener = () => {};
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", { get() { return child; }, configurable: true });
    parent.HTMLIFrameElement = { prototype: proto };
    applyPostMessage(parent);
    const el = Object.create(proto);
    void el.contentWindow;
    child.parent.postMessage({ ping: 1 }, "https://site.example");
    expect(invokedInChild).toBe(true);
    expect(parentSent).toEqual([[{ ping: 1 }, ENGINE]]);
    let seen: { origin?: string; source?: unknown } = {};
    child.addEventListener("message", (ev: { origin: string; source: unknown }) => { seen = ev; });
    listeners[0]({ origin: ENGINE, source: parent, data: "pong" });
    expect(seen.origin).toBe("https://site.example");
    expect(seen.source).toBe(child.parent);
  });

  it("wraps sibling frame lookups on parent.frames and virtualizes cross-frame location via __zl", () => {
    const parent = realm();
    parent.__zl = { origin: "https://site.example", href: "https://site.example/" };
    parent.frames = parent;
    const sibSent: unknown[][] = [];
    const sibling = realm();
    sibling.__zl = { origin: "https://site.example", href: "https://site.example/sib" };
    sibling.postMessage = (...a: unknown[]) => { sibSent.push(a); };
    applyPostMessage(parent);
    applyPostMessage(sibling);
    parent["sib-frame"] = sibling;

    const child = realm();
    child.parent = parent;
    applyPostMessage(child);
    expect(child.parent.location).toBe(parent.__zl);
    const sibPx = child.parent.frames["sib-frame"];
    expect(sibPx.location).toBe(sibling.__zl);
    sibPx.postMessage("hello", "https://site.example");
    expect(sibSent).toEqual([["hello", ENGINE]]);
  });

  it("relabels cap:ready e.source for about:srcdoc before contentWindow is ever read", () => {
    const parent = realm();
    parent.__zlVO = "https://trycap.dev";
    parent.__ZL = { locationOrigin: "virtual" };
    parent.__zlRG = (x: string) => x;
    parent.postMessage = () => {};
    const child = realm();
    child.location = { origin: ENGINE, href: "about:srcdoc" };
    child.parent = parent;
    child.addEventListener = () => {};
    child.removeEventListener = () => {};
    const proto: Record<string, any> = {};
    Object.defineProperty(proto, "contentWindow", { get() { return child; }, configurable: true });
    parent.HTMLIFrameElement = { prototype: proto };
    const el = Object.create(proto);
    parent.document = {
      querySelectorAll: (sel: string) => (sel === "iframe,frame" ? [el] : []),
    };
    applyPostMessage(parent);
    hookSubcontext(parent, child);
    const relabeled = childProxyByFrame(parent, ENGINE, child);
    expect(relabeled).toBeDefined();
    expect(relabeled).toBe(el.contentWindow);
  });
});
