import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: { ready: async () => {} },
  altRegister: () => {},
}));

vi.mock("../ws-runtime", () => ({
  wsBridge: { open: () => {}, closeAll: () => {} },
}));

vi.mock("../request", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../request")>();
  return { ...mod, pageCacheClear: async () => {} };
});

import { handleControlEvent } from "../control";
import { applyAnchorShim, applyUrlShim, urlVirtual } from "../bootstrap/anchorshim";
import { applyNavGuard } from "../bootstrap/navguard";
import { b64uEncode, decodeClientUrl } from "../codec";
import bootSrc from "../bootstrap.ts?raw";

const deps = { ready: Promise.resolve(), persistRoute: async () => {} };

const mkEvent = (sourceUrl: string, msg: unknown) => {
  const posted: unknown[] = [];
  const ev = {
    data: msg,
    ports: [{ postMessage: (p: unknown) => posted.push(p), close: () => {} }],
    source: { url: sourceUrl, id: "c1" },
  } as unknown as ExtendableMessageEvent;
  return { ev, posted };
};

const tok = (dest: string) => b64uEncode(new TextEncoder().encode(dest));

function makeClass(prop: string) {
  const store = new WeakMap<object, string>();
  const proto: Record<string, any> = {
    setAttribute(this: any, n: string, v: string) {
      (this._attrs ?? (this._attrs = {}))[n] = v;
    },
    getAttribute(this: any, n: string) {
      return (this._attrs ?? {})[n] ?? null;
    },
  };
  Object.defineProperty(proto, prop, {
    configurable: true,
    get(this: any) {
      return store.get(this);
    },
    set(this: any, v: string) {
      store.set(this, v);
    },
  });
  return {
    proto,
    make() {
      return Object.create(proto) as Record<string, any>;
    },
    set(el: any, v: string) {
      store.set(el, v);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("zl:decodeRoutes (worker oracle)", () => {
  it("decodes the page's own routes; garbage, non-strings and overlong decode to null", async () => {
    vi.stubGlobal("self", { location: { origin: "https://w.example.org" } });
    const dest = "https://real.site/x?y=1";
    const rel = "/j/" + tok(dest);
    const abs = "https://w.example.org" + rel;
    expect(decodeClientUrl(new URL(abs))).toBe(dest);
    expect(decodeClientUrl(new URL("https://w.example.org/plain"))).toBe(null);
    const { ev, posted } = mkEvent("https://w.example.org/j/AbCdEfGhIjKlMn", {
      type: "zl:decodeRoutes",
      routes: [rel, abs, "https://w.example.org/plain", 42, null, "x".repeat(3000)],
    });
    await handleControlEvent(ev, deps);
    expect(posted).toEqual([{ ok: true, dests: [dest, dest, null, null, null, null] }]);
  });

  it("bounds the batch at 64 routes", async () => {
    vi.stubGlobal("self", { location: { origin: "https://w.example.org" } });
    const routes: unknown[] = [];
    for (let i = 0; i < 70; i++) routes.push("/notaroute");
    const { ev, posted } = mkEvent("https://w.example.org/j/AbCdEfGhIjKlMn", {
      type: "zl:decodeRoutes",
      routes,
    });
    await handleControlEvent(ev, deps);
    const r = posted[0] as { ok: boolean; dests: unknown[] };
    expect(r.ok).toBe(true);
    expect(r.dests.length).toBe(64);
    expect(r.dests.every((d) => d === null)).toBe(true);
  });
});

describe("applyAnchorShim wiring", () => {
  it("virtualizes parser-inserted anchor reads after the decode reply", async () => {
    const LOC = "https://engine.host/j/abc";
    const ENGINE = "https://engine.host";
    const dest = "https://real.site/page";
    const attr = "/j/" + tok(dest);
    const abs = "https://engine.host" + attr;
    const anchor = makeClass("href");
    const elemProto: Record<string, any> = {
      getAttribute(this: any, n: string) {
        return (this._attrs ?? {})[n] ?? null;
      },
    };

    const el = anchor.make();
    anchor.set(el, abs);
    el._attrs = { href: attr };
    const aEl = Object.create(elemProto) as Record<string, any>;
    aEl.tagName = "A";
    aEl._attrs = { href: attr };
    const divEl = Object.create(elemProto) as Record<string, any>;
    divEl.tagName = "DIV";
    divEl._attrs = { href: attr };
    const sent: Array<{ type: string; routes: string[] }> = [];
    const ports: Array<{ postMessage: (p: unknown) => void }> = [];
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: {
          postMessage: (
            m: { type: string; routes: string[] },
            t: Array<{ postMessage: (p: unknown) => void }>,
          ) => {
            sent.push(m);
            ports.push(t[0]);
          },
        },
      },
    });
    const w: Record<string, any> = {
      HTMLAnchorElement: { prototype: anchor.proto },
      document: { readyState: "complete", querySelectorAll: () => [el, aEl] },
      location: { href: LOC },
      Element: { prototype: elemProto },
    };
    applyNavGuard(w, LOC, ENGINE);
    applyAnchorShim(w);

    expect(el.href).toBe(abs);
    for (let i = 0; i < 300 && sent.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(sent.length).toBe(1);
    expect(sent[0].type).toBe("zl:decodeRoutes");

    expect(sent[0].routes).toEqual([attr, abs]);
    ports[0].postMessage({ ok: true, dests: [dest, dest] });
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    expect(el.href).toBe(dest);
    expect(aEl.getAttribute("href")).toBe(dest);
    expect(divEl.getAttribute("href")).toBe(attr);
  });

  it("keeps the native route read when no controller answers (honest degrade)", async () => {
    const LOC = "https://engine.host/j/abc";
    const dest = "https://other.site/p";
    const attr = "/j/" + tok(dest);
    const abs = "https://engine.host" + attr;
    const anchor = makeClass("href");
    const el = anchor.make();
    anchor.set(el, abs);
    el._attrs = { href: attr };
    vi.stubGlobal("navigator", { serviceWorker: {} });
    const w: Record<string, any> = {
      HTMLAnchorElement: { prototype: anchor.proto },
      document: { readyState: "complete", querySelectorAll: () => [el] },
      location: { href: LOC },
    };
    applyNavGuard(w, LOC, "https://engine.host");
    applyAnchorShim(w);
    expect(el.href).toBe(abs);

    await new Promise((r) => setTimeout(r, 280));
    expect(el.href).toBe(abs);
  });
});

describe("install ordering", () => {
  it("bootstrap installs the nav guard before the anchor shim", () => {
    const a = bootSrc.indexOf("applyNavGuard");
    const b = bootSrc.indexOf("applyAnchorShim");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
  });
});

describe("deep-document coverage and the SVG/AREA seams", () => {
  it("virtualizes anchors beyond the first scan window (100-anchor paging)", async () => {
    const LOC = "https://engine.host/j/abc";
    const ENGINE = "https://engine.host";
    const anchor = makeClass("href");
    const els: Array<Record<string, any>> = [];
    const destOf = new Map<string, string>();
    for (let i = 0; i < 100; i++) {
      const dest = "https://real.site/p" + i;
      const attr = "/j/" + tok(dest);
      const abs = ENGINE + attr;
      const el = anchor.make();
      anchor.set(el, abs);
      el._attrs = { href: attr };
      els.push(el);
      destOf.set(attr, dest);
      destOf.set(abs, dest);
    }
    const sent: Array<{ type: string; routes: string[] }> = [];
    const ports: Array<{ postMessage: (p: unknown) => void }> = [];
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: {
          postMessage: (
            m: { type: string; routes: string[] },
            t: Array<{ postMessage: (p: unknown) => void }>,
          ) => {
            sent.push(m);
            ports.push(t[0]);
          },
        },
      },
    });
    const w: Record<string, any> = {
      HTMLAnchorElement: { prototype: anchor.proto },
      document: { readyState: "complete", querySelectorAll: () => els },
      location: { href: LOC },
    };
    applyNavGuard(w, LOC, ENGINE);
    applyAnchorShim(w);

    for (let round = 0; round < 16; round++) {
      for (let i = 0; i < 60 && sent.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!sent.length) break;
      const m = sent.shift()!;
      ports.shift()!.postMessage({ ok: true, dests: m.routes.map((r) => destOf.get(r) ?? null) });
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 260));
    expect(sent.length).toBe(0);
    expect(els[64].href).toBe("https://real.site/p64");
    expect(els[99].href).toBe("https://real.site/p99");
  });

  it("virtualizes SVG animated href reads on a memo hit; pending reads keep the native object", async () => {
    const LOC = "https://engine.host/j/abc";
    const dest = "https://real.site/svg";
    const attr = "/j/" + tok(dest);
    const svgAnim: Record<string, any> = { baseVal: attr, animVal: attr };
    const svgProto: Record<string, any> = {
      getAttribute(this: any, n: string) {
        return (this._attrs ?? {})[n] ?? null;
      },
    };
    Object.defineProperty(svgProto, "href", {
      configurable: true,
      enumerable: true,
      get() {
        return svgAnim;
      },
    });
    const svgEl = Object.create(svgProto) as Record<string, any>;
    svgEl._attrs = { href: attr };
    const sent: Array<{ type: string; routes: string[] }> = [];
    const ports: Array<{ postMessage: (p: unknown) => void }> = [];
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: {
          postMessage: (
            m: { type: string; routes: string[] },
            t: Array<{ postMessage: (p: unknown) => void }>,
          ) => {
            sent.push(m);
            ports.push(t[0]);
          },
        },
      },
    });
    const w: Record<string, any> = {
      SVGAElement: { prototype: svgProto },
      document: { readyState: "complete", querySelectorAll: () => [svgEl] },
      location: { href: LOC },
      Element: { prototype: svgProto },
    };
    applyAnchorShim(w);
    expect(svgEl.href).toBe(svgAnim);
    expect(svgEl.href.baseVal).toBe(attr);
    for (let i = 0; i < 60 && sent.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sent.length).toBe(1);
    ports[0].postMessage({ ok: true, dests: [dest, dest] });
    await new Promise((r) => setTimeout(r, 10));

    expect(svgEl.href.baseVal).toBe(dest);
    expect(svgEl.href.animVal).toBe(dest);
    svgEl.href.baseVal = "https://w.example/x";
    expect(svgAnim.baseVal).toBe("https://w.example/x");
  });

  it("virtualizes AREA property reads through the nav guard swap row (the area seam was already covered)", async () => {
    const LOC = "https://engine.host/j/abc";
    const ENGINE = "https://engine.host";
    const dest = "https://real.site/map";
    const attr = "/j/" + tok(dest);
    const abs = ENGINE + attr;
    const area = makeClass("href");
    const el = area.make();
    area.set(el, abs);
    el._attrs = { href: attr };
    const sent: Array<{ type: string; routes: string[] }> = [];
    const ports: Array<{ postMessage: (p: unknown) => void }> = [];
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: {
          postMessage: (
            m: { type: string; routes: string[] },
            t: Array<{ postMessage: (p: unknown) => void }>,
          ) => {
            sent.push(m);
            ports.push(t[0]);
          },
        },
      },
    });
    const w: Record<string, any> = {
      HTMLAreaElement: { prototype: area.proto },
      document: { readyState: "complete", querySelectorAll: () => [el] },
      location: { href: LOC },
    };
    applyNavGuard(w, LOC, ENGINE);
    applyAnchorShim(w);

    expect(el.href).toBe(abs);
    for (let i = 0; i < 60 && sent.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    ports[0].postMessage({ ok: true, dests: [dest, dest] });
    await new Promise((r) => setTimeout(r, 10));
    expect(el.href).toBe(dest);
  });
});

describe("applyAnchorShim MutationObserver scoping", () => {
  it("skips full-document querySelectorAll on unrelated childList mutations", async () => {
    let docQsa = 0;
    let moCb: ((muts?: unknown[]) => void) | null = null;
    class FakeMO {
      constructor(cb: (muts?: unknown[]) => void) { moCb = cb; }
      observe() {}
    }
    const w: Record<string, any> = {
      MutationObserver: FakeMO,
      Element: { prototype: { getAttribute() { return null; } } },
      document: {
        readyState: "complete",
        documentElement: {},
        querySelectorAll: () => { docQsa++; return []; },
      },
      location: { href: "https://engine.host/j/abc" },
    };
    applyAnchorShim(w);
    await new Promise((r) => setTimeout(r, 120));
    const afterInit = docQsa;
    expect(afterInit).toBeGreaterThan(0);

    // Leaf non-URL element addition should not trigger a full-document scan
    moCb!([{ type: "childList", addedNodes: [{ nodeType: 1, tagName: "DIV", childElementCount: 0 }] }]);
    await new Promise((r) => setTimeout(r, 120));
    expect(docQsa).toBe(afterInit);
  });

  it("synchronously decodes /__zl_nav__/ URLs in urlVirtual and new URL()", () => {
    const target = "https://www.gstatic.com/recaptcha/releases/v1/recaptcha__en.js";
    const marker = "https://engine.host/__zl_nav__/" + tok(target);
    expect(urlVirtual(marker)).toBe(target);
    const w: Record<string, any> = { URL };
    applyUrlShim(w);
    const u = new w.URL(marker);
    expect(u.origin).toBe("https://www.gstatic.com");
    expect(u.href).toBe(target);
  });

  it("preserves raw getAttribute src for /_next/static/ SCRIPT chunks (Turbopack chunk matching)", () => {
    const rawAttr = "https://engine.host/j/AV8vjDcf6hlvtUuPTe_Q6_vr/_next/static/chunks/0jdolu3eczj7_.js";
    const elemProto = {
      getAttribute(this: any, n: string) {
        return this._attrs?.[n.toLowerCase()] ?? null;
      },
      setAttribute() {},
    };
    const scriptEl = Object.create(elemProto) as Record<string, any>;
    scriptEl.tagName = "SCRIPT";
    scriptEl._attrs = { src: rawAttr };
    const w: Record<string, any> = {
      __zlVO: "https://browser.lol",
      Element: { prototype: elemProto },
      location: { href: "https://engine.host/en/create", origin: "https://engine.host" },
    };
    applyAnchorShim(w);
    expect(scriptEl.getAttribute("src")).toBe(rawAttr);
  });

  it("synchronously decodes /__zl_prel__/ paths on IFRAME getAttribute src (bscframe)", () => {
    const elemProto = {
      getAttribute(this: any, n: string) {
        return this._attrs?.[n.toLowerCase()] ?? null;
      },
      setAttribute() {},
    };
    const iframeEl = Object.create(elemProto) as Record<string, any>;
    iframeEl.tagName = "IFRAME";
    iframeEl._attrs = { src: "/v3/signin/identifier/__zl_prel__/%2F_%2Fbscframe" };
    const w: Record<string, any> = {
      __zlVO: "https://accounts.google.com",
      Element: { prototype: elemProto },
      location: { href: "https://engine.host/v3/signin/identifier", origin: "https://engine.host" },
    };
    applyAnchorShim(w);
    expect(iframeEl.getAttribute("src")).toBe("/_/bscframe");
  });

  it("unrewrites innerHTML and outerHTML proxy URLs and keeps getters native", () => {
    const navTarget = "https://www.gstatic.com/_/mss/boq-identity/app.js?a=1&b=2";
    const navB64 = Buffer.from(navTarget, "utf8").toString("base64url");
    const elemProto: Record<string, any> = {
      getAttribute(this: any, n: string) {
        return this._attrs?.[n.toLowerCase()] ?? null;
      },
      setAttribute() {},
    };
    Object.defineProperty(elemProto, "innerHTML", {
      configurable: true,
      get(this: any) { return this._inner; },
      set(this: any, v: string) { this._inner = v; },
    });
    Object.defineProperty(elemProto, "outerHTML", {
      configurable: true,
      get(this: any) { return `<div>${this._inner}</div>`; },
      set(this: any, v: string) { this._inner = v; },
    });
    const el = Object.create(elemProto) as Record<string, any>;
    el._inner = `<script src="http://localhost:6002/__zl_nav__/${navB64}?x=1&amp;y=2"></script><iframe src="http://localhost:6002/v3/signin/identifier/__zl_prel__/%2F_%2Fbscframe"></iframe>`;
    const w: Record<string, any> = {
      __ZL: { locationOrigin: "virtual" },
      __zlVO: "https://accounts.google.com",
      Element: { prototype: elemProto },
      location: { href: "http://localhost:6002/v3/signin/identifier", origin: "http://localhost:6002" },
    };
    applyAnchorShim(w);
    const inner = el.innerHTML as string;
    const outer = el.outerHTML as string;
    expect(inner).not.toContain("localhost:6002");
    expect(inner).not.toContain("__zl_nav__");
    expect(inner).not.toContain("__zl_prel__");
    expect(inner).toContain('src="/_/bscframe"');
    expect(inner).toContain("https://www.gstatic.com/_/mss/boq-identity/app.js?a=1&amp;b=2");
    expect(outer).toBe(`<div>${inner}</div>`);
    expect(Object.getOwnPropertyDescriptor(elemProto, "outerHTML")!.get?.name).toBe("get outerHTML");
  });
});

describe("base element href virtualization", () => {
  it("virtualizes <base href> on getAttribute and HTMLBaseElement.prototype.href", () => {
    const dest = "https://login.nvgs.nvidia.com/";
    const marker = "/__zl_nav__/" + Buffer.from(dest).toString("base64url");
    class FakeElement {
      tagName = "BASE";
      _attrs: Record<string, string>;
      constructor(href: string) { this._attrs = { href }; }
      getAttribute(n: string) { return this._attrs[n.toLowerCase()] ?? null; }
    }
    class FakeBaseElement extends FakeElement {
      get href() { return "https://engine.host" + this._attrs.href; }
    }
    const base = new FakeBaseElement(marker);
    const w: Record<string, unknown> = {
      location: { origin: "https://engine.host", href: "https://engine.host/v1/login" },
      __zlVO: "https://login.nvgs.nvidia.com",
      Element: FakeElement,
      HTMLBaseElement: FakeBaseElement,
      document: {
        readyState: "complete",
        querySelectorAll: () => [],
      },
    };
    applyAnchorShim(w);
    expect(base.getAttribute("href")).toBe(dest);
    expect(base.href).toBe(dest);
  });
});
