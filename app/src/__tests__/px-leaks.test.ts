import { describe, expect, it, vi } from "vitest";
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

  it("virtualizes Worker self.origin, WorkerLocation, Error.stack, and hides __ZL globals in Blob Workers", async () => {
    const G = globalThis as Record<string, unknown>;
    const origLoc = Object.getOwnPropertyDescriptor(G, "location");
    const origOrigin = Object.getOwnPropertyDescriptor(G, "origin");
    const origWLP = Object.getOwnPropertyDescriptor(G, "WorkerLocation");
    const origRevoke = URL.revokeObjectURL;
    const origPrep = (Error as unknown as { prepareStackTrace?: unknown }).prepareStackTrace;
    const origGOPN = Object.getOwnPropertyNames;
    const origOwnKeys = Reflect.ownKeys;

    const rawBlob = "blob:https://engine.host/1111-2222";
    const revoked: string[] = [];
    class FakeWorkerLocation {
      get href() { return rawBlob; }
      get origin() { return "https://engine.host"; }
      get protocol() { return "blob:"; }
      get host() { return ""; }
      get hostname() { return ""; }
      get port() { return ""; }
      get pathname() { return "https://engine.host/1111-2222"; }
      get search() { return ""; }
      get hash() { return ""; }
      toString() { return this.href; }
    }
    const loc = new FakeWorkerLocation();
    try {
      Object.defineProperty(G, "WorkerLocation", { value: FakeWorkerLocation, configurable: true, writable: true });
      Object.defineProperty(G, "location", { value: loc, configurable: true, writable: true });
      Object.defineProperty(G, "origin", { get: () => "https://engine.host", configurable: true });
      URL.revokeObjectURL = (u: string) => { revoked.push(u); };
      (Error as unknown as { prepareStackTrace?: unknown }).prepareStackTrace = undefined;
      G.__ZL_PREFIX__ = "/zl/";
      G.__ZL_SITE__ = "tok";
      G.__ZL_WORKER_BASE__ = "https://ic.px-cloud.net/bd/sync.html";

      const mod = await import("../worker-prelude");
      mod.installWorkerPrelude("");

      expect(G.origin).toBe("https://ic.px-cloud.net");
      expect(loc.href).toBe("blob:https://ic.px-cloud.net/1111-2222");
      expect(loc.origin).toBe("https://ic.px-cloud.net");
      expect(loc.pathname).toBe("https://ic.px-cloud.net/1111-2222");
      expect(loc.toString()).toBe("blob:https://ic.px-cloud.net/1111-2222");
      expect(Object.getOwnPropertyNames(G).filter((k) => k.startsWith("__zl") || k.startsWith("__ZL"))).toEqual([]);
      expect(Reflect.ownKeys(G).filter((k) => typeof k === "string" && (k.startsWith("__zl") || k.startsWith("__ZL")))).toEqual([]);

      (G.URL as { revokeObjectURL: (u: string) => void }).revokeObjectURL(loc.href);
      expect(revoked).toEqual([rawBlob]);

      const prep = (Error as unknown as { prepareStackTrace?: (e: Error, s: unknown[]) => string }).prepareStackTrace;
      expect(typeof prep).toBe("function");
      const scrubbed = prep!(new Error("probe"), [{ toString: () => `${rawBlob}:10:5` }]);
      expect(scrubbed).toContain("blob:https://ic.px-cloud.net/1111-2222:10:5");
      expect(scrubbed).not.toContain("engine.host");
    } finally {
      Object.defineProperty(Object, "getOwnPropertyNames", { value: origGOPN, configurable: true, writable: true });
      Object.defineProperty(Reflect, "ownKeys", { value: origOwnKeys, configurable: true, writable: true });
      (Error as unknown as { prepareStackTrace?: unknown }).prepareStackTrace = origPrep;
      if (origLoc) Object.defineProperty(G, "location", origLoc); else delete G.location;
      if (origOrigin) Object.defineProperty(G, "origin", origOrigin); else delete G.origin;
      if (origWLP) Object.defineProperty(G, "WorkerLocation", origWLP); else delete G.WorkerLocation;
      URL.revokeObjectURL = origRevoke;
      delete G.__zl;
    }
  });
});

describe("link, StyleSheet, and img DOM virtualization", () => {
  it("decodes proxy routes on link[href], StyleSheet.href, and img[src]", async () => {
    
    vi.resetModules();
    const { applyAnchorShim } = await import("../bootstrap/anchorshim");
    const routeCss = "https://engine.host/zl/AbCdEfGhIjKlMnOpQrStUvWx";
    const routeImg = "https://engine.host/zl/ZyXwVuTsRqPoNmLkJiHgFeDc";
    const realCss = "https://css.rbxcdn.com/app.css";
    const realImg = "https://images.rbxcdn.com/logo.png";

    
    delete (globalThis as any).__zlSwCtl;
    vi.stubGlobal("navigator", {
        serviceWorker: {
          controller: {
            postMessage(msg: { type?: string; routes?: string[] }, ports: MessagePort[]) {
              if (msg?.type === "zl:decodeRoutes" && ports?.[0]) {
                const dests = (msg.routes || []).map((r) =>
                  r === routeCss ? realCss : r === routeImg ? realImg : null,
                );
                ports[0].postMessage({ ok: true, dests });
              }
            },
          },
        },
    });

    try {
      class FakeElement {
        tagName: string;
        _attrs: Record<string, string>;
        constructor(tag: string, attrs: Record<string, string>) {
          this.tagName = tag;
          this._attrs = attrs;
        }
        getAttribute(n: string): string | null {
          return this._attrs[n] ?? null;
        }
      }
      class FakeImg extends FakeElement {
        get src() { return this._attrs.src || ""; }
      }
      class FakeStyleSheet {
        _href: string;
        constructor(h: string) { this._href = h; }
        get href(): string | null { return this._href; }
      }

      const linkEl = new FakeElement("LINK", { href: routeCss });
      const imgEl = new FakeImg("IMG", { src: routeImg });
      const sheet = new FakeStyleSheet(routeCss);

      const fakeWin: Record<string, unknown> = {
        __zlVO: "https://www.roblox.com",
        location: { href: "https://engine.host/zl/page", origin: "https://engine.host" },
        Element: FakeElement,
        HTMLImageElement: FakeImg,
        StyleSheet: FakeStyleSheet,
        document: {
          readyState: "complete",
          documentElement: {},
          querySelectorAll(sel: string) {
            if (sel.includes("link[href]")) return [linkEl];
            if (sel.includes("img[src]")) return [imgEl];
            return [];
          },
        },
      };

      applyAnchorShim(fakeWin);
      await new Promise((r) => setTimeout(r, 400));

      expect(linkEl.getAttribute("href")).toBe(realCss);
      expect(imgEl.getAttribute("src")).toBe(realImg);
      expect(imgEl.src).toBe(realImg);
      expect(sheet.href).toBe(realCss);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
