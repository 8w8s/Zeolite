import { describe, expect, it } from "vitest";
import { dynamicGlobalsScript } from "../transform";
import { applyNavGuard } from "../bootstrap/navguard";
import { childProxyByFrame } from "../bootstrap/postmsg";
import { applyRelay, zlBwPreludeClearForTests } from "../bootstrap/relay";

describe("PerimeterX / HUMAN proxy leak fixes", () => {
  it("matches PerimeterX / HUMAN script hosts for dynamic computed-key rewriting", () => {
    expect(dynamicGlobalsScript("https://captcha.px-cdn.net/PXu6b0qd2S/captcha.js?a=c")).toBe(true);
    expect(dynamicGlobalsScript("https://tzm.px-cloud.net/ns?c=1")).toBe(true);
    expect(dynamicGlobalsScript("https://client.perimeterx.net/PXu6b0qd2S/main.min.js")).toBe(true);
    expect(dynamicGlobalsScript("https://cdn.humansecurity.com/auditor.js")).toBe(true);
    expect(dynamicGlobalsScript("https://www.roblox.com/js/app.js")).toBe(false);
    expect(dynamicGlobalsScript("https://evil-px-cdn.net/captcha.js")).toBe(false);
    expect(dynamicGlobalsScript("")).toBe(false);
  });

  it("reads iframe contentDocument/contentWindow/addEventListener via prototypes without tripping own-property spies", () => {
    let traps = 0;
    class FakeEventTarget {
      listeners: Array<[string, () => void]> = [];
      addEventListener(ev: string, fn: () => void) {
        this.listeners.push([ev, fn]);
      }
    }
    const childWin: Record<string, unknown> = { __ZL: { v: 1 }, location: { href: "about:blank" } };
    childWin.window = childWin;
    const childDoc: Record<string, unknown> = { baseURI: "about:blank", defaultView: childWin };
    class FakeIFrame extends FakeEventTarget {
      get contentDocument() { return childDoc; }
      get contentWindow() { return childWin; }
    }

    const iframe = new FakeIFrame();
    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      get() { traps++; return childDoc; },
    });
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      get() { traps++; return childWin; },
    });
    Object.defineProperty(iframe, "addEventListener", {
      configurable: true,
      get() { traps++; return FakeEventTarget.prototype.addEventListener; },
    });

    class FakeMO { observe() {} }
    const doc: Record<string, unknown> = {
      documentElement: {},
      querySelectorAll: (sel: string) => (sel === "iframe,frame" ? [iframe] : []),
    };
    const w: Record<string, unknown> = {
      EventTarget: FakeEventTarget,
      HTMLIFrameElement: FakeIFrame,
      MutationObserver: FakeMO,
      document: doc,
      location: { href: "https://engine.test/" },
    };

    applyNavGuard(w, "https://www.roblox.com/", "https://engine.test");
    expect(traps).toBe(0);
    expect(iframe.listeners.length).toBe(1);

    childProxyByFrame(w, "https://engine.test", childWin);
    expect(traps).toBe(0);
  });

  it("derives virtual base URL from __zlVO for clean-URL navset frames without __ZL.vpath", async () => {
    zlBwPreludeClearForTests();
    const G = globalThis as Record<string, unknown>;
    const origFetch = G.fetch;
    const origNav = G.navigator;
    const origAdd = G.addEventListener;
    const fetchUrls: string[] = [];

    class FakeWorker {
      static lastUrl = "";
      constructor(u: string) { FakeWorker.lastUrl = u; }
    }
    try {
      G.addEventListener = () => {};
      Object.defineProperty(G, "navigator", { value: {
        serviceWorker: {
          controller: { scriptURL: "https://engine.host/sw.js", postMessage() {} },
          addEventListener() {},
        },
      }, configurable: true, writable: true });
      G.fetch = (u: string) => {
        fetchUrls.push(String(u));
        return Promise.resolve(new Response("PRELUDE self.__zlPreludeInit=1;", { status: 200 }));
      };
      const w: Record<string, unknown> = {
        Worker: FakeWorker,
        __zlVO: "https://ic.px-cloud.net",
      };
      applyRelay(w, "tok", "https://engine.host/bd/sync.html?v=123#456|1");
      await new Promise((r) => setTimeout(r, 20));
      const warm = fetchUrls.find((u) => u.includes("/zl-bw/"));
      expect(warm).toBeDefined();
      const c = JSON.parse(decodeURIComponent(String(warm).split("?c=")[1]));
      expect(c).toEqual({ s: "tok", b: "https://ic.px-cloud.net/bd/sync.html?v=123#456|1" });
    } finally {
      G.fetch = origFetch;
      Object.defineProperty(G, "navigator", { value: origNav, configurable: true, writable: true });
      G.addEventListener = origAdd;
    }
  });
});
