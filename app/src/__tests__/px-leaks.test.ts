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
    expect(dynamicGlobalsScript("https://iframe.hsprotect.net/main.js")).toBe(true);
    expect(dynamicGlobalsScript("https://pxchk.net/sensor.js")).toBe(true);
    expect(dynamicGlobalsScript("https://s.px-client.net/a.js")).toBe(true);
    expect(dynamicGlobalsScript("https://www.roblox.com/PXbf8PROpW/main.min.js")).toBe(true);
    expect(dynamicGlobalsScript("https://www.roblox.com/PXbf8PROpW/captcha/captcha.js")).toBe(true);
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

describe("PerimeterX srcdoc/about:blank subrealm and perfstack fixes", () => {
  it("injects __zlSub prelude for srcdoc with external script or opaque sandbox and initializes __zlP + null origin", async () => {
    const { hookSubcontext } = await import("../bootstrap/postmsg");
    const { applyPerfStackShim } = await import("../bootstrap/perfstack");
    const { navEncode } = await import("../bootstrap/navguard");

    const rawAttrs = new WeakMap<object, Record<string, string>>();
    class FakeIframe {
      tagName = "IFRAME";
      get srcdoc() { return rawAttrs.get(this)?.srcdoc ?? ""; }
      set srcdoc(v: string) {
        const m = rawAttrs.get(this) ?? {};
        m.srcdoc = v;
        rawAttrs.set(this, m);
      }
      get sandbox() { return rawAttrs.get(this)?.sandbox ?? ""; }
      set sandbox(v: string) {
        const m = rawAttrs.get(this) ?? {};
        m.sandbox = v;
        rawAttrs.set(this, m);
      }
      setAttribute(k: string, v: string) {
        const m = rawAttrs.get(this) ?? {};
        m[k] = v;
        rawAttrs.set(this, m);
      }
      getAttribute(k: string) { return rawAttrs.get(this)?.[k] ?? null; }
      addEventListener() {}
    }

    const parent: Record<string, unknown> = {
      __ZL: { locationOrigin: "virtual", perfStack: "on" },
      __zlVO: "https://www.roblox.com",
      __zlPerfStack: true,
      HTMLIFrameElement: FakeIframe,
      location: { href: "http://127.0.0.1:8083/j/tok", origin: "http://127.0.0.1:8083" },
      document: { documentElement: {}, querySelectorAll: () => [] },
    };
    applyNavGuard(parent, "http://127.0.0.1:8083/j/tok", "http://127.0.0.1:8083");

    const f = new FakeIframe();
    f.setAttribute("sandbox", "allow-scripts");
    expect(rawAttrs.get(f)?.sandbox).toBe("allow-scripts allow-same-origin");
    f.srcdoc = '<script>window.RI_PARAMS={};</script><script src="https://ri.px-cloud.net/index.js?a=1"></script>';
    const written = rawAttrs.get(f)?.srcdoc ?? "";
    expect(written).toContain("parent.__zlSub(window)");
    expect(written).toContain(navEncode("https://ri.px-cloud.net/index.js?a=1"));

    class ChildObj {}
    const child: Record<string, unknown> = {
      Object: {
        prototype: ChildObj.prototype,
        defineProperty: Object.defineProperty,
        getOwnPropertyNames: Object.getOwnPropertyNames,
        getOwnPropertySymbols: Object.getOwnPropertySymbols,
        getOwnPropertyDescriptors: Object.getOwnPropertyDescriptors,
      },
      Reflect,
      DOMException,
      location: { href: "about:srcdoc", origin: "http://127.0.0.1:8083" },
      document: {},
      parent,
      navigator: { serviceWorker: { controller: { scriptURL: "http://127.0.0.1:8083/sw.js" } } },
      Navigator: { prototype: { serviceWorker: {} } },
      performance: {
        getEntries: () => [{ name: "http://127.0.0.1:8083" + navEncode("https://ri.px-cloud.net/index.js?a=1"), entryType: "resource" }],
        getEntriesByType: () => [],
        getEntriesByName: () => [],
      },
    };
    Object.defineProperty(child, "origin", { configurable: true, enumerable: true, get: () => "http://127.0.0.1:8083" });
    Object.defineProperty(child, "frameElement", { configurable: true, enumerable: true, get: () => f });

    hookSubcontext(parent, child, true);
    expect(typeof child.__zlP).toBe("function");
    expect(child.origin).toBe("null");
    expect(child.frameElement).toBeNull();
    expect(child.__zlVO).toBe("null");

    const entries = (child.performance as { getEntries: () => Array<{ name: string }> }).getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe("https://ri.px-cloud.net/index.js?a=1");

    // Non-opaque about:blank child inherits parent's virtual origin
    const blank: Record<string, unknown> = {
      Object: {
        prototype: Object.create(null),
        defineProperty: Object.defineProperty,
        getOwnPropertyNames: Object.getOwnPropertyNames,
        getOwnPropertySymbols: Object.getOwnPropertySymbols,
        getOwnPropertyDescriptors: Object.getOwnPropertyDescriptors,
      },
      Reflect,
      location: { href: "about:blank", origin: "http://127.0.0.1:8083" },
      document: {},
      parent,
    };
    Object.defineProperty(blank, "origin", { configurable: true, enumerable: true, get: () => "http://127.0.0.1:8083" });
    hookSubcontext(parent, blank, false);
    expect(blank.origin).toBe("https://www.roblox.com");
    expect(typeof applyPerfStackShim).toBe("function");

    // Proxied child documents with their own __ZL or /j/ route must keep their own origin
    const proxiedWithZL: Record<string, unknown> = {
      __ZL: { site: "other", vpath: "/" },
      location: { href: "http://127.0.0.1:8083/some/path", origin: "http://127.0.0.1:8083" },
      document: {},
      parent,
    };
    hookSubcontext(parent, proxiedWithZL, false);
    expect("__zlVO" in proxiedWithZL).toBe(false);
    expect("__zl" in proxiedWithZL).toBe(false);

    const proxiedRoute: Record<string, unknown> = {
      location: { href: "http://127.0.0.1:8083/j/tok123", origin: "http://127.0.0.1:8083" },
      document: {},
      parent,
    };
    hookSubcontext(parent, proxiedRoute, false);
    expect("__zlVO" in proxiedRoute).toBe(false);
    expect("__zl" in proxiedRoute).toBe(false);
  });

  it("virtualizes XMLHttpRequest.prototype.responseURL for minted and virtual-origin requests", async () => {
    const { applyReemit, recordMinted } = await import("../bootstrap/mint");
    class FakeXHR {
      _url = "";
      open(_m: string, u: string) { this._url = u; }
      setRequestHeader() {}
      send() {}
      abort() {}
      get responseURL(): string { return this._url; }
    }
    const w: Record<string, unknown> = {
      __zlVO: "https://scalebrowser.net",
      location: { href: "https://engine.host/check/captcha", origin: "https://engine.host" },
      XMLHttpRequest: FakeXHR,
    };
    applyReemit(w);
    recordMinted("/zl/mintedTok123456", "https://collector.px-cloud.net/api/v2/collector");

    const x1 = new FakeXHR();
    x1._url = "https://engine.host/zl/mintedTok123456";
    expect(x1.responseURL).toBe("https://collector.px-cloud.net/api/v2/collector");

    const x2 = new FakeXHR();
    x2._url = "https://engine.host/api/verify";
    expect(x2.responseURL).toBe("https://scalebrowser.net/api/verify");

    const x3 = new FakeXHR();
    x3._url = "";
    expect(x3.responseURL).toBe("");
  });
});
