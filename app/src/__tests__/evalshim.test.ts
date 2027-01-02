import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import vm from "node:vm";
import { applyEvalShim } from "../bootstrap/evalshim";
import { presentSurface, snapshotSurface } from "../bootstrap/present";

function makeWin(src?: string) {
  const calls: unknown[][] = [];
  const native = vi.fn((...a: unknown[]) => {
    calls.push(a);
    return "native-result";
  });
  const w: Record<string, unknown> = {
    eval: native,
    document: src === undefined ? {} : { currentScript: { src } },
  };
  return { w, calls, native };
}

describe("applyEvalShim", () => {
  it("installs nothing when the site gate is off", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "native", "on", "off", vi.fn());
    expect(w.eval).toBe(native);
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("installs nothing when eval-shim is off (the run-18 default disarm)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", undefined, "off", load);
    applyEvalShim(w, "virtual", "off", "off", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("installs nothing without a currentScript src", () => {
    const { w, native } = makeWin();
    const load = vi.fn();
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
  });

  it("wraps eval and loads the sibling module once, derived from the bootstrap src", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(w.eval).not.toBe(native);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("is once-per-realm", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("passes strings through unchanged before the renamer lands (fail-closed)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(out).toBe("native-result");
    expect(native).toHaveBeenCalledWith("location.origin");
  });

  it("renames string sources through __zlRG and passes the rest of the args", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const out = (w.eval as (...a: unknown[]) => unknown)("location.origin", "extra");
    expect(out).toBe("native-result");
    expect(native).toHaveBeenCalledWith("__zl.origin", "extra");
  });

  it("fails closed when the renamer throws", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = () => {
      throw new Error("boom");
    };
    (w.eval as (s: string) => unknown)("location.origin");
    expect(native).toHaveBeenCalledWith("location.origin");
  });

  it("returns non-string arguments unchanged", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    w.__zlRG = vi.fn();
    const obj = { code: 1 };
    const out = (w.eval as (...a: unknown[]) => unknown)(obj);
    expect(out).toBe("native-result");
    expect(w.__zlRG).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledWith(obj);
  });

  it("passes TrustedScript-wrapped programs through native, unrenamed (live-source survey)", () => {

    const w: Record<string, unknown> = {
      eval: (s: unknown) => (0, eval)(s as string),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const rg = vi.fn((js: string) => js);
    w.__zlRG = rg;
    const ts = { toString: () => "6*7" };
    Object.defineProperty(ts, Symbol.toStringTag, { value: "TrustedScript" });
    const out = (w.eval as (a: unknown) => unknown)(ts);
    expect(out).toBe(ts);
    expect(rg).not.toHaveBeenCalled();
  });

  it("forwards property reads to the native callee (name, toString stay native-shaped)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", vi.fn(() => Promise.resolve()));
    expect((w.eval as { name?: string }).name).toBe(native.name);

    expect(String(w.eval)).toBe("function () { [native code] }");
  });

  it("propagates a runtime throw from the renamed program without re-running the original (run 16)", () => {

    const w: Record<string, unknown> = {
      eval: (s: unknown) => (0, eval)(s as string),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js + ";throw new Error('vm-broke')";
    const g = globalThis as Record<string, unknown>;
    g.__zlRun17 = 0;
    expect(() =>
      (w.eval as (s: string) => unknown)("globalThis.__zlRun17++;"),
    ).toThrow("vm-broke");
    expect(g.__zlRun17).toBe(1);
    delete g.__zlRun17;
  });

  it("falls back to the native bytes only when the renamed source does not parse", () => {
    const w: Record<string, unknown> = {
      eval: (s: unknown) => (0, eval)(s as string),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = () => "{ this does not parse";
    const g = globalThis as Record<string, unknown>;
    const out = (w.eval as (s: string) => unknown)("globalThis.__zlRun17b = 41;");
    expect(g.__zlRun17b).toBe(41);
    expect(out).toBe(41);
    delete g.__zlRun17b;
  });

  it("passes the realm's frame flag to the renamer (run 17)", () => {
    const probe = (topOf: (w: Record<string, unknown>) => unknown) => {
      const native = vi.fn();
      const w: Record<string, unknown> = {
        eval: native,
        document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      };
      w.top = topOf(w);
      applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
      const rg = vi.fn((js: string) => js);
      w.__zlRG = rg;
      (w.eval as (s: string) => unknown)("top.location");
      return rg.mock.calls[0];
    };

    expect(probe((w) => w)).toEqual(["top.location", false, false]);

    expect(probe(() => ({}))).toEqual(["top.location", true, false]);

    expect(probe(() => undefined)).toEqual(["top.location", false, false]);
  });

  it("installs the shim mark non-enumerable (run 17)", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    expect(w.__zlEvalShim).toBe(true);
    expect(Object.keys(w)).not.toContain("__zlEvalShim");
    expect(Object.getOwnPropertyDescriptor(w, "__zlEvalShim")?.enumerable).toBe(false);
  });
});

describe("applyEvalShim TrustedScript seam (run 19)", () => {

  function makeTTWin() {
    const minted: unknown[][] = [];
    const policy = {
      getName: () => "test-policy",
      createScript: (...a: unknown[]) => {
        minted.push(a);
        return { __trusted: a[0] };
      },
    };

    const htmlPolicy = { createHTML: (s: unknown) => ({ __html: s }) };
    const w: Record<string, unknown> = {
      eval: vi.fn((...a: unknown[]) => a[0]),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      trustedTypes: Object.create({
        createPolicy: vi.fn((name: string) => (name === "html" ? htmlPolicy : policy)),
      }),
    };
    return { w, minted, policy, htmlPolicy };
  }

  it("renames string sources at createScript time, before the native mint", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    const out = p.createScript("location.origin");
    expect(out).toEqual({ __trusted: "__zl.origin" });
    expect(minted[0][0]).toBe("__zl.origin");
  });

  it("rides the realm's frame flag to the renamer", () => {
    const { w } = makeTTWin();
    w.top = {};
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const rg = vi.fn((js: string) => js);
    w.__zlRG = rg;
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("top.location");
    expect(rg.mock.calls[0]).toEqual(["top.location", true, false]);
  });

  it("fails closed before the renamer lands (original bytes minted)", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("location.origin");
    expect(minted[0][0]).toBe("location.origin");
  });

  it("fails closed when the renamer throws", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = () => {
      throw new Error("boom");
    };
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("location.origin");
    expect(minted[0][0]).toBe("location.origin");
  });

  it("keeps non-string createScript inputs unchanged", () => {
    const { w, minted } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = vi.fn((js: string) => js);
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: unknown) => unknown } }).createPolicy("test", {});
    const obj = { code: 1 };
    p.createScript(obj);
    expect(minted[0][0]).toBe(obj);
    expect(w.__zlRG).not.toHaveBeenCalled();
  });

  it("forwards policy members other than createScript untouched", () => {
    const { w } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js;
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { getName: () => string } }).createPolicy("test", {});
    expect(p.getName()).toBe("test-policy");
  });

  it("leaves policies without createScript alone (no invented members)", () => {
    const { w } = makeTTWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js;
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript?: unknown } }).createPolicy("html", { createHTML: null });
    expect(p.createScript).toBeUndefined();
  });

  it("keeps trustedTypes visible and the factory non-enumerably wrapped", () => {
    const { w, policy } = makeTTWin();
    const natCP = (w.trustedTypes as { createPolicy: unknown }).createPolicy;
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const tt = w.trustedTypes as Record<string, unknown>;
    expect(tt.createPolicy).not.toBe(natCP);
    expect(Object.keys(tt)).not.toContain("createPolicy");
    expect(Object.getOwnPropertyDescriptor(tt, "createPolicy")?.enumerable).toBe(false);
  });

  it("installs nothing on the TT lane when the site gate is off", () => {
    const { w } = makeTTWin();
    const natCP = (w.trustedTypes as { createPolicy: unknown }).createPolicy;
    applyEvalShim(w, "virtual", "off", "off", () => Promise.resolve());
    expect((w.trustedTypes as { createPolicy: unknown }).createPolicy).toBe(natCP);
  });
});

describe("applyEvalShim Function seam and renamer preload (run 20)", () => {

  function makeFunWin() {
    const built: unknown[][] = [];
    const nativeFun = vi.fn(function zlNat(...a: unknown[]) {
      built.push(a);
      return function zlBody(..._r: unknown[]) {
        return "fn";
      };
    });
    const links: Record<string, unknown>[] = [];
    const w: Record<string, unknown> = {
      eval: vi.fn((...a: unknown[]) => a[0]),
      Function: nativeFun,
      document: {
        currentScript: { src: "https://engine.host/zlsw/bootstrap.js" },
        head: {
          appendChild: (n: Record<string, string>) => {
            links.push(n);
          },
        },
        createElement: (_t: string) => {
          const link: Record<string, unknown> = {
            setAttribute: function setAttr(
              this: Record<string, unknown>,
              k: string,
              v: string,
            ) {
              this[k] = v;
            },
          };
          return link;
        },
      },
    };
    return { w, built, nativeFun, links };
  }

  it("wraps window.Function when armed and never when the gate is off", () => {
    const a = makeFunWin();
    applyEvalShim(a.w, "virtual", "on", "on", () => Promise.resolve());
    expect(a.w.Function).not.toBe(a.nativeFun);
    const b = makeFunWin();
    applyEvalShim(b.w, "virtual", "off", "off", () => Promise.resolve());
    expect(b.w.Function).toBe(b.nativeFun);
  });

  it("renames the single-program body through __zlRG on both the call and construct forms", () => {
    const { w, built } = makeFunWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const F = w.Function as (...a: unknown[]) => unknown;
    F("location.origin");
    new (F as unknown as new (...a: unknown[]) => unknown)("location.origin");
    expect(built[0][0]).toBe("__zl.origin");
    expect(built[1][0]).toBe("__zl.origin");
  });

  it("rides the realm's frame flag to the renamer", () => {
    const { w } = makeFunWin();
    w.top = {};
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    const rg = vi.fn((js: string) => js);
    w.__zlRG = rg;
    const F = w.Function as (...a: unknown[]) => unknown;
    F("location.origin");
    expect(rg.mock.calls[0]).toEqual(["location.origin", true, false]);
  });

  it("fails closed before the renamer lands and when the renamer throws", () => {
    const a = makeFunWin();
    applyEvalShim(a.w, "virtual", "on", "on", () => Promise.resolve());
    (a.w.Function as (...a: unknown[]) => unknown)("location.origin");
    expect(a.built[0][0]).toBe("location.origin");
    const b = makeFunWin();
    applyEvalShim(b.w, "virtual", "on", "off", () => Promise.resolve());
    b.w.__zlRG = () => {
      throw new Error("boom");
    };
    (b.w.Function as (...a: unknown[]) => unknown)("location.origin");
    expect(b.built[0][0]).toBe("location.origin");
  });

  it("keeps non-string and parameter-shadowed calls native (conservative skip)", () => {
    const { w, built } = makeFunWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = vi.fn((js: string) => js.replace("location", "__zl"));
    const F = w.Function as (...a: unknown[]) => unknown;
    const obj = { code: 1 };
    F(obj);
    F("location", "return 1");
    expect(built[0][0]).toBe(obj);
    expect(built[1]).toEqual(["location", "return 1"]);
    expect(w.__zlRG).not.toHaveBeenCalled();
  });

  it("renames the body argument when the parameter arguments are clean", () => {
    const { w, built } = makeFunWin();
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    w.__zlRG = (js: string) => js.replace("location", "__zl");
    const F = w.Function as (...a: unknown[]) => unknown;
    F("a", "b", "return location.href");
    expect(built[0]).toEqual(["a", "b", "return __zl.href"]);
  });

  it("preserves the realm's own descriptor shape on the Function shadow", () => {
    const { w } = makeFunWin();
    Object.defineProperty(w, "Function", {
      value: w.Function,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const nat = w.Function;
    applyEvalShim(w, "virtual", "on", "on", () => Promise.resolve());
    expect(w.Function).not.toBe(nat);
    const d = Object.getOwnPropertyDescriptor(w, "Function");
    expect(d?.writable).toBe(true);
    expect(d?.enumerable).toBe(true);
    expect(d?.configurable).toBe(true);
  });

  it("preloads the sibling wasm in parallel with the module chain", () => {
    const { w, links } = makeFunWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(links.length).toBe(1);
    expect(links[0].rel).toBe("preload");
    expect(links[0].as).toBe("fetch");
    expect(links[0].crossorigin).toBe("anonymous");
    expect(links[0].href).toBe("https://engine.host/zlsw/rewriter_wasm_bg.wasm");
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("injects no preload without a DOM head but still loads the module (fail-closed)", () => {
    const { w } = makeFunWin();
    (w.document as { head?: unknown }).head = undefined;
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "on", load);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("applyEvalShim scoped arming (run 23)", () => {
  it("keeps native eval in the page realm while the renamer warms", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "off", load);
    expect(w.eval).toBe(native);
    expect(w.__zlEvalShim).toBeUndefined();
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("shadows Function in the page realm without wrapping eval", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const natF = function nop() {};
    w.Function = natF;
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()));
    expect(w.eval).toBe(native);
    expect(w.Function).not.toBe(natF);
  });

  it("installs nothing when the doc scope is on but the site key is off", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load);
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("applyEvalShim per-seam split (run 28)", () => {
  it("renamer key alone arms the warmup but keeps eval, Function and TrustedScript native", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const natF = function nop() {};
    w.Function = natF;
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "off", load, "on");
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
    expect(w.eval).toBe(native);
    expect(w.Function).toBe(natF);
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("sentinel mark + renamer key (site key off) wraps eval - the bscframe-only arm", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(w.eval).not.toBe(native);
    expect(w.__zlEvalShim).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("sentinel mark without the renamer key and site key off installs nothing", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "off");
    expect(w.eval).toBe(native);
    expect(load).not.toHaveBeenCalled();
    expect(w.__zlEvalShim).toBeUndefined();
  });

  it("legacy site key still arms every seam (back-compat)", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const natF = function nop() {};
    w.Function = natF;
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()));
    expect(w.Function).not.toBe(natF);
    expect(w.eval).toBe(native);
  });
});

function makeBscWin() {
  const calls: unknown[][] = [];
  const native = vi.fn((...a: unknown[]) => {
    calls.push(a);
    return "native-result";
  });
  const parentLoc = {
    href: "https://engine.host/",
    origin: "https://engine.host",
    protocol: "https:",
    host: "engine.host",
    hostname: "engine.host",
    port: "",
    pathname: "/",
    search: "",
    hash: "",
    assign: vi.fn(),
    replace: vi.fn(),
    reload: vi.fn(),
  };
  const natParent: Record<string, unknown> = {
    location: parentLoc,
    postMessage: vi.fn(),
  };
  const w: Record<string, unknown> = {
    eval: native,
    document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    location: { href: "https://engine.host/_/bscframe" },
    parent: natParent,
  };
  return { w, natParent, parentLoc, native, calls };
}

describe("applyEvalShim ancestor stand-in (sentinel mode)", () => {
  it("defines __zlAnc only in the marked sentinel realm", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    const anc = w.__zlAnc as Record<string, unknown> | undefined;
    expect(anc).toBeDefined();
    expect(anc).not.toBe(w);
    expect(anc?.top).toBe(anc);
    expect(anc?.parent).toBe(anc);
  });

  it("keeps the frame-detection identity a real browser answers", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    const anc = w.__zlAnc as Record<string, unknown>;

    expect(anc.location).not.toBe(w.location);
    expect(anc.location).not.toBe(w.__zl);
    expect(anc).not.toBe(w);

    expect(anc.top).toBe(anc.parent);
  });

  it("answers the stand-in location with the virtual origin once __zlVO lands", () => {
    const { w, parentLoc } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    w.__zlVO = "https://accounts.google.com";
    parentLoc.pathname = "/v3/signin/identifier";
    parentLoc.search = "?continue=x";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier?continue=x");
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.protocol).toBe("https:");
    expect(loc.host).toBe("accounts.google.com");
    expect(loc.hostname).toBe("accounts.google.com");
    expect(loc.port).toBe("");
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.search).toBe("?continue=x");
  });

  it("answers the native parent values before __zlVO lands (never a fabricated origin)", () => {
    const { w, parentLoc } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.href).toBe(parentLoc.href);
    expect(loc.origin).toBe("https://engine.host");
  });

  it("never defines top/parent (the [LegacyUnforgeable] surface stays untouched)", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(Object.getOwnPropertyDescriptor(w, "__zlAnc")?.configurable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(w, "__zlAnc")?.enumerable).toBe(false);
  });

  it("installs nothing outside the sentinel mark (page realm has no __zlAnc)", () => {
    const { w } = makeBscWin();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "on", "off", load, "on");
    w.__zlVO = "https://accounts.google.com";
    expect(w.__zlAnc).toBeUndefined();
  });

  it("installs nothing when the origin gate is off", () => {
    const { w } = makeBscWin();
    applyEvalShim(w, "native", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlAnc).toBeUndefined();
  });

  it("installs nothing when the parent location is unreadable (fail-closed)", () => {
    const { w } = makeBscWin();
    (w.parent as Record<string, unknown>).location = undefined;
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlAnc).toBeUndefined();
  });

  it("forwards navigation and postMessage to the native parent", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    const anc = w.__zlAnc as Record<string, unknown>;
    (anc.location as { assign(u: string): void }).assign("/next");
    expect(parentLoc.assign).toHaveBeenCalledWith("/next");
    (anc as { postMessage(...a: unknown[]): void }).postMessage("m", "https://accounts.google.com");
    expect(natParent.postMessage).toHaveBeenCalledWith("m", "https://accounts.google.com");
  });

  it("passes the sentinel flag to the renamer only when the stand-in exists", () => {
    const { w, native, calls } = makeBscWin();
    const seen: Array<boolean | undefined> = [];
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlRG = (js: string, frame?: boolean, sentinel?: boolean) => {
      seen.push(sentinel);
      return sentinel ? js.replace(/\btop\b/g, "__zlAnc") : js;
    };
    (w.eval as (s: string) => unknown)("top.location.hostname");
    expect(seen).toEqual([true]);
    expect(native).toHaveBeenCalledWith("__zlAnc.location.hostname");
    delete w.__zlAnc;
    (w.eval as (s: string) => unknown)("top.location.hostname");
    expect(native).toHaveBeenLastCalledWith("top.location.hostname");
    expect(calls.length).toBe(2);
  });

  it("is idempotent across repeated applies (the once-gate covers the stand-in)", () => {
    const { w } = makeBscWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    const first = w.__zlAnc;
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlAnc).toBe(first);
  });

  it("reports the parent virtual view path when __zl is present (no /j/ route leak)", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/AbCdEf_route_token";
    parentLoc.search = "";
    natParent.__zl = {
      href: "https://accounts.google.com/v3/signin/identifier?continue=x",
      pathname: "/v3/signin/identifier",
      search: "?continue=x",
      hash: "",
    };
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.search).toBe("?continue=x");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier?continue=x");
    expect(loc.origin).toBe("https://accounts.google.com");
  });

  it("reads the parent __zl lazily at get-time (late parent view install still wins)", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/j/route_token");

    natParent.__zl = { href: "https://accounts.google.com/v3/signin/identifier", pathname: "/v3/signin/identifier", search: "", hash: "" };
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier");
  });

  it("falls back to native parent members when __zl is unreadable or shapeless", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    parentLoc.search = "?native=1";
    natParent.__zl = { pathname: 42 };
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/j/route_token");
    expect(loc.search).toBe("?native=1");
    expect(loc.href).toBe("https://accounts.google.com/j/route_token?native=1");
  });

  it("reports the SW-delivered parent virtual path (ancPath) over the native /j/ route (b8)", () => {
    const { w, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/AbCdEf_route_token";
    parentLoc.search = "";
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "/v3/signin/identifier?continue=x&hl=en");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/v3/signin/identifier");
    expect(loc.search).toBe("?continue=x&hl=en");
    expect(loc.hash).toBe("");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/identifier?continue=x&hl=en");
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.host).toBe("accounts.google.com");
  });

  it("prefers the SW-delivered ancPath over a readable parent __zl (b8)", () => {
    const { w, natParent, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    natParent.__zl = { href: "https://accounts.google.com/stale", pathname: "/stale", search: "", hash: "" };
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "/v3/signin/challenge/pwd");
    w.__zlVO = "https://accounts.google.com";
    const loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/v3/signin/challenge/pwd");
    expect(loc.href).toBe("https://accounts.google.com/v3/signin/challenge/pwd");
  });

  it("fails closed to the native parent path when ancPath is absent or invalid (b8)", () => {
    const { w, parentLoc } = makeBscWin();
    parentLoc.pathname = "/j/route_token";
    parentLoc.search = "?t=1";
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    w.__zlVO = "https://accounts.google.com";
    let loc = (w.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/j/route_token");
    expect(loc.href).toBe("https://accounts.google.com/j/route_token?t=1");

    const { w: w3, parentLoc: pl3 } = makeBscWin();
    pl3.pathname = "/j/tok2";
    applyEvalShim(w3, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "https://evil.example/x");
    w3.__zlVO = "https://accounts.google.com";
    loc = (w3.__zlAnc as Record<string, unknown>).location as Record<string, unknown>;
    expect(loc.pathname).toBe("/j/tok2");
  });

  it("ignores ancPath outside the sentinel mark (page realm gets no __zlAnc) (b8)", () => {
    const { w } = makeBscWin();
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()), "on", undefined, undefined, "/v3/signin/identifier");
    expect(w.__zlAnc).toBeUndefined();
  });
});

describe("applyEvalShim bluetooth lane", () => {
  function makeNavRealm() {
    const realm = makeWin("https://engine.host/zlsw/bootstrap.js");
    const w = realm.w;
    class FakeNavigator {
      get bluetooth() {
        return { getAvailability: () => Promise.resolve(true) };
      }
    }
    w.Navigator = FakeNavigator;
    w.navigator = Object.create(FakeNavigator.prototype);
    return {
      w,
      Navigator: FakeNavigator as unknown as {
        prototype: { bluetooth?: { getAvailability: () => Promise<boolean> } };
      },
      navigator: w.navigator as Record<string, unknown>,
    };
  }

  it("preserves navigator.bluetooth in the armed gated realm (no prototype tampering)", () => {
    const { w, navigator, Navigator } = makeNavRealm();
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "on", load, "on");
    expect(Object.getOwnPropertyDescriptor((w.Navigator as { prototype: object }).prototype, "bluetooth")).toBeDefined();
    expect("bluetooth" in navigator).toBe(true);
    expect(typeof Navigator.prototype.bluetooth?.getAvailability).toBe("function");
  });

  it("keeps the API in a realm that never armed (ungated sites byte-identical)", () => {
    const { w, Navigator } = makeNavRealm();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off");
    expect("bluetooth" in (w.navigator as object)).toBe(true);
    expect(typeof Navigator.prototype.bluetooth?.getAvailability).toBe("function");
  });
});

describe("applyEvalShim eval-rewrite lane", () => {
  it("publishes the fail-closed __zlRG stub synchronously when armed", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "off", load, "off", "on");

    const rg = w.__zlRG as (a: unknown) => unknown;
    expect(typeof rg).toBe("function");
    const obj = { program: "location.origin" };
    expect(rg(obj)).toBe(obj);
    expect(rg("location.origin")).toBe("location.origin");

    expect(w.eval).not.toBe(native);
    expect(load).toHaveBeenCalledWith("https://engine.host/zlsw/evalrw.js");
  });

  it("publishes the stub non-enumerably", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off", "on");
    expect(Object.keys(w)).not.toContain("__zlRG");
  });

  it("publishes nothing when the key is off", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on");
    expect(w.__zlRG).toBeUndefined();
  });

  it("installs the __zlAnc stand-in and keeps native eval for direct calls", () => {

    const { w, native } = makeBscWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off", "on", "on");
    expect(w.__zlAnc).toBeDefined();
    expect(w.eval).toBe(native);
    expect(w.__zlIEval).not.toBe(native);
  });

  it("keeps caller lexical scope for direct eval and preserves the indirect wrapper", () => {
    const { w } = makeBscWin();
    delete w.eval;
    const context = vm.createContext(w);
    const native = vm.runInContext("eval", context) as (source: string) => unknown;
    w.eval = native;
    w.__ZL = { evalRewrite: "on", evalSentinel: "on", evalShimRenamer: "on" };
    snapshotSurface(w);
    presentSurface(w);
    expect(w.eval).toBe(native);
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on", "on");

    const direct = vm.runInContext(
      `(function () {
        var localScopeMarker = 42;
        return [
          eval(__zlRG("localScopeMarker")),
          (eval)(__zlRG("localScopeMarker")),
          eval(...[__zlRG("localScopeMarker")]),
        ];
      })()`,
      context,
    );
    const indirect = vm.runInContext(
      `(function () {
        var localScopeMarker = 42;
        try { return __zlIEval("localScopeMarker"); } catch (error) { return error.name; }
      })()`,
      context,
    );

    expect(w.eval).toBe(native);
    expect(w.__zlIEval).not.toBe(native);
    expect(direct).toEqual([42, 42, 42]);
    expect(indirect).toBe("ReferenceError");
  });

  it("keeps legacy eval presentation outside derived sentinel rewrite", () => {
    const { w, native } = makeWin("https://engine.host/zlsw/bootstrap.js");
    snapshotSurface(w);
    presentSurface(w);
    expect(w.eval).not.toBe(native);
  });

  it("rewrites indirect window.eval under evalRewrite without creating __zlAnc", () => {
    const { w, calls } = makeWin("https://engine.host/zlsw/bootstrap.js");
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off", "on");
    setRG(w, (js: string) => js.replace(/\blocation\b/g, "__zl"));
    (w.eval as (s: string) => unknown)("location.origin");
    expect(calls).toEqual([["__zl.origin"]]);
    expect(w.__zlAnc).toBeUndefined();
  });

  it("enforces CSP noEval with EvalError on eval and Function without loading evalrw", () => {
    const { w, calls } = makeWin("https://engine.host/zlsw/bootstrap.js");
    w.Function = Function;
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "off", load, "off", "off", "off", undefined, "on");
    expect(load).not.toHaveBeenCalled();
    expect(() => (w.eval as (s: string) => unknown)("location.origin")).toThrow(EvalError);
    expect((w.eval as (n: number) => unknown)(42)).toBe("native-result");
    const F = w.Function as new (...a: string[]) => unknown;
    expect(() => new F("return 1")).toThrow(EvalError);
    expect(() => (w.Function as (...a: string[]) => unknown)("return 1")).toThrow(EvalError);
    expect(calls).toEqual([[42]]);
  });

  it("inherits parent's live __zlRG synchronously in child frames without reloading evalrw.js", () => {
    const parentRg = vi.fn((js: string, f?: boolean, s?: boolean) => `rw(${f},${s}):${js}`);
    const parent: Record<string, unknown> = {
      __zl: { href: "https://accounts.google.com/" },
      __zlRG: parentRg,
      location: { href: "https://engine.host/v3/signin/identifier", origin: "https://engine.host", pathname: "/v3/signin/identifier", search: "", hash: "" },
    };
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    w.parent = parent;
    const load = vi.fn(() => Promise.resolve());
    applyEvalShim(w, "virtual", "off", "off", load, "off", "on", "on");
    expect(load).not.toHaveBeenCalled();
    const out = (w.__zlRG as (js: string) => string)("location.origin");
    expect(out).toBe("rw(true,true):location.origin");
  });

  it("does not mark TrustedScript as rewritten when createScript ran against the pre-load stub", () => {
    const { w } = makeWin("https://engine.host/zlsw/bootstrap.js");
    const evalSeen: string[] = [];
    w.eval = (v: unknown) => { evalSeen.push(String(v)); return String(v); };
    w.trustedTypes = {
      isScript: (v: unknown) => !!(v && typeof v === "object" && "__ts" in (v as object)),
      createPolicy: (_n: string, rules: { createScript: (s: string) => string }) => ({
        createScript: (s: string) => ({ __ts: true, toString: () => rules.createScript(s) }),
      }),
    };
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "off", "on");
    const pol = (w.trustedTypes as { createPolicy: (n: string, r: { createScript: (s: string) => string }) => { createScript: (s: string) => unknown } }).createPolicy("bg", { createScript: (s) => s });
    const earlyTs = pol.createScript("location.origin");
    // Now real __zlRG finishes loading (via defineProperty, just like evalrw.ts)
    Object.defineProperty(w, "__zlRG", { value: (s: string) => s.replace("location", "__zl"), configurable: true });
    (w.__zlIEval as (v: unknown) => unknown)(earlyTs);
    expect(evalSeen).toEqual(["__zl.origin"]);
  });
});

describe("sentinel-realm runtime eval virtualization (armed Proxy)", () => {

  const indirect = globalThis.eval as (s: string) => unknown;
  let savedZl: unknown;
  beforeEach(() => {
    savedZl = (globalThis as Record<string, unknown>).__zl;
    (globalThis as Record<string, unknown>).__zl = {
      href: "https://accounts.google.com/",
      origin: "https://accounts.google.com",
    };
    vi.stubGlobal("location", { origin: "https://engine.example" });
  });
  afterEach(() => {
    if (savedZl === undefined) delete (globalThis as Record<string, unknown>).__zl;
    else (globalThis as Record<string, unknown>).__zl = savedZl;
    vi.unstubAllGlobals();
  });

  function makeRealWin() {
    const seen: string[] = [];
    const rec = (s: string) => {
      seen.push(s);
      return indirect(s);
    };
    const w: Record<string, unknown> = {
      eval: rec,
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    };
    return { w, seen, rec };
  }
  const renamer = (js: string): string => js.replace(/\blocation\b/g, "__zl");

  it("eval of a bare-location string in the gated sentinel realm reports accounts.google.com", () => {
    const { w, seen, rec } = makeRealWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.eval).not.toBe(rec);
    w.__zlRG = renamer;
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(seen).toEqual(["__zl.origin"]);
    expect(out).toBe("https://accounts.google.com");
  });

  it("proxy key off keeps native behavior in the same realm shape", () => {
    const { w, seen, rec } = makeRealWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on");
    expect(w.eval).toBe(rec);
    w.__zlRG = renamer;
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(seen).toEqual(["location.origin"]);
    expect(out).toBe("https://engine.example");
  });

  it("a non-gated realm (location-origin native) is unaffected even with the key on", () => {
    const { w, seen, rec } = makeRealWin();
    applyEvalShim(w, "native", "off", "on", vi.fn(() => Promise.resolve()), "on");
    expect(w.eval).toBe(rec);
    w.__zlRG = renamer;
    const out = (w.eval as (s: string) => unknown)("location.origin");
    expect(seen).toEqual(["location.origin"]);
    expect(out).toBe("https://engine.example");
  });
});

function setRG(w: Record<string, unknown>, rg: (js: string) => string): void {
  Object.defineProperty(w, "__zlRG", { value: rg, configurable: true });
}

describe("gsign-b6: sentinel-realm TrustedScript lanes", () => {

  function makeTTWin() {
    const minted: unknown[][] = [];
    const policy = {
      getName: () => "test-policy",
      createScript: (...a: unknown[]) => {
        minted.push(a);
        return { __trusted: a[0] };
      },
    };
    const htmlPolicy = { createHTML: (s: unknown) => ({ __html: s }) };
    const w: Record<string, unknown> = {
      eval: vi.fn((...a: unknown[]) => a[0]),
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      trustedTypes: Object.create({
        createPolicy: vi.fn((name: string) => (name === "html" ? htmlPolicy : policy)),
      }),
    };
    return { w, minted, policy, htmlPolicy };
  }

  const sentinel = (w: Record<string, unknown>) =>
    applyEvalShim(w, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");

  it("arms the mint-time rename in the bscframe sentinel realm (evalProxy on, page shim off)", () => {
    const { w, minted } = makeTTWin();
    sentinel(w);
    setRG(w, (js: string) => js.replace("location", "__zl"));
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    const out = p.createScript("location.origin");
    expect(out).toEqual({ __trusted: "__zl.origin" });
    expect(minted[0][0]).toBe("__zl.origin");
  });

  it("sentinel-realm TT lane fails closed before the renamer lands", () => {
    const { w, minted } = makeTTWin();
    sentinel(w);
    const p = (w.trustedTypes as { createPolicy: (n: string, o: unknown) => { createScript: (s: string) => unknown } }).createPolicy("test", {});
    p.createScript("location.origin");
    expect(minted[0][0]).toBe("location.origin");
  });

  it("sentinel-realm TT lane stays off when evalProxy and evalRewrite are off, and arms when evalRewrite is on", () => {
    const { w } = makeTTWin();
    const natCP = (w.trustedTypes as { createPolicy: unknown }).createPolicy;
    applyEvalShim(w, "virtual", "off", "off", () => Promise.resolve(), "on", "off", "on");
    expect((w.trustedTypes as { createPolicy: unknown }).createPolicy).toBe(natCP);
    const { w: w2 } = makeTTWin();
    const natCP2 = (w2.trustedTypes as { createPolicy: unknown }).createPolicy;
    applyEvalShim(w2, "virtual", "off", "off", () => Promise.resolve(), "on", "on", "on");
    expect((w2.trustedTypes as { createPolicy: unknown }).createPolicy).not.toBe(natCP2);
  });

  function makeTSWin(opts?: { rejectPolicy?: boolean }) {
    const calls: unknown[][] = [];
    const native = vi.fn((...a: unknown[]) => {
      calls.push(a);
      return "native-result";
    });
    const policies: string[] = [];
    const trustedTypes = {
      isScript: (v: unknown) =>
        typeof v === "object" && v !== null && (v as { __ts?: boolean }).__ts === true,
      createPolicy: (name: string, _rules: unknown) => {
        if (opts?.rejectPolicy) throw new TypeError("policy name rejected by CSP");
        policies.push(name);
        return { createScript: (s: unknown) => ({ __ts: true, src: s }) };
      },
    };
    const w: Record<string, unknown> = {
      eval: native,
      document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
      trustedTypes,
    };
    return { w, calls, native, policies };
  }
  const ts = (src: string) => ({ __ts: true, src, toString() { return this.src; } });

  it("eval of a TrustedScript in the sentinel realm re-mints the renamed source", () => {
    const { w, calls, policies } = makeTSWin();
    sentinel(w);
    setRG(w, (js: string) => js.replace(/\blocation\b/g, "__zl"));
    const out = (w.__zlIEval as (...a: unknown[]) => unknown)(ts("location.origin"));
    expect(out).toBe("native-result");
    expect(policies.length).toBe(1);
    const got = calls[0][0] as { __ts?: boolean; src?: string };
    expect(got.__ts).toBe(true);
    expect(got.src).toBe("__zl.origin");
  });

  it("reuses the cached identity policy across evals", () => {
    const { w, calls, policies } = makeTSWin();
    sentinel(w);
    setRG(w, (js: string) => js.replace(/\blocation\b/g, "__zl"));
    (w.__zlIEval as (...a: unknown[]) => unknown)(ts("location.origin"));
    (w.__zlIEval as (...a: unknown[]) => unknown)(ts("location.href"));
    expect(policies.length).toBe(1);
    expect((calls[1][0] as { src?: string }).src).toBe("__zl.href");
  });

  it("passes content through unchanged before the wasm renamer lands (identity stub)", () => {
    const { w, calls } = makeTSWin();
    sentinel(w);
    (w.__zlIEval as (...a: unknown[]) => unknown)(ts("location.origin"));
    const got = calls[0][0] as { __ts?: boolean; src?: string };
    expect(got.__ts).toBe(true);
    expect(got.src).toBe("location.origin");
  });

  it("fails closed when the CSP rejects the re-mint policy name", () => {
    const { w, calls } = makeTSWin({ rejectPolicy: true });
    sentinel(w);
    setRG(w, (js: string) => js.replace(/\blocation\b/g, "__zl"));
    const arg = ts("location.origin");
    (w.__zlIEval as (...a: unknown[]) => unknown)(arg);
    expect(calls[0][0]).toBe(arg);
  });

  it("passes non-TrustedScript non-string args through untouched", () => {
    const { w, calls } = makeTSWin();
    sentinel(w);
    setRG(w, (js: string) => js);
    const arg = { plain: 1 };
    (w.__zlIEval as (...a: unknown[]) => unknown)(arg);
    expect(calls[0][0]).toBe(arg);
  });

  it("keeps the parse-only fallback for a renamed mint that fails to parse", () => {
    const { w, calls, native } = makeTSWin();
    sentinel(w);
    setRG(w, () => "(((");
    native.mockImplementation((...a: unknown[]) => {
      if (a[0] && typeof a[0] === "object" && (a[0] as { src?: string }).src === "(((") {
        throw new SyntaxError("bad parse");
      }
      calls.push(a);
      return "native-result";
    });
    const arg = ts("location.origin");
    (w.__zlIEval as (...a: unknown[]) => unknown)(arg);

    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe(arg);
  });
});

describe("sentinel native Location virtualization", () => {
  function makeLocWin() {
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "href", {
      configurable: true,
      get: () => "https://engine.test/zl/x",
    });
    Object.defineProperty(proto, "origin", {
      configurable: true,
      get: () => "https://engine.test",
    });
    const w: Record<string, unknown> = {
      eval: (s: unknown) => s,
      document: { currentScript: { src: "https://engine.test/zlsw/bootstrap.js" } },
      Location: { prototype: proto },
      __zl: {
        href: "https://accounts.google.com/_/bscframe",
        origin: "https://accounts.google.com",
        ancestorOrigins: { length: 0 },
      },
    };
    return { w, proto };
  }

  it("sentinel on redefines Location.prototype reads to the virtual view", () => {
    const { w, proto } = makeLocWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on", "on", "on");
    const loc = Object.create(proto) as { href: string; origin: string };
    expect(loc.href).toBe("https://accounts.google.com/_/bscframe");
    expect(loc.origin).toBe("https://accounts.google.com");
  });

  it("sentinel ancestorOrigins lists the parent virtual origin", () => {
    const { w, proto } = makeLocWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on", "on", "on");
    const loc = Object.create(proto) as {
      ancestorOrigins: {
        length: number;
        0: string;
        item(i: number): string | null;
        contains(s: string): boolean;
      };
    };
    expect(loc.ancestorOrigins.length).toBe(1);
    expect(loc.ancestorOrigins[0]).toBe("https://accounts.google.com");
    expect(loc.ancestorOrigins.item(0)).toBe("https://accounts.google.com");
    expect(loc.ancestorOrigins.item(1)).toBe(null);
    expect(loc.ancestorOrigins.contains("https://accounts.google.com")).toBe(true);
  });

  it("sentinel off leaves Location.prototype native", () => {
    const { w, proto } = makeLocWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on", "on", "off");
    const loc = Object.create(proto) as { href: string; origin: string };
    expect(loc.href).toBe("https://engine.test/zl/x");
    expect(loc.origin).toBe("https://engine.test");
  });
});

describe("applyEvalShim cross-origin pane realm", () => {
  function makePaneWin() {
    const calls: unknown[][] = [];
    const native = vi.fn((...a: unknown[]) => {
      calls.push(a);
      return "native-result";
    });
    const nativeFun = vi.fn(function zlNat(..._a: unknown[]) {
      return function zlBody(..._r: unknown[]) {
        return "fn";
      };
    });
    const natParent: Record<string, unknown> = { postMessage: vi.fn() };
    Object.defineProperty(natParent, "location", {
      get() {
        throw new Error("cross-origin");
      },
    });
    const w: Record<string, unknown> = {
      eval: native,
      Function: nativeFun,
      document: {
        currentScript: { src: "https://engine.host/zlsw/bootstrap.js" },
      },
      location: {
        href: "https://engine.host/zl/accounts.google.com/v3/signin/identifier",
      },
      parent: natParent,
      top: natParent,
      __zlVO: "https://accounts.google.com",
    };
    return { w, natParent, native, nativeFun, calls };
  }

  it("arms the eval Proxy in the page realm when eval-shim-proxy is on", () => {
    const { w, native } = makePaneWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on");
    expect(w.eval).not.toBe(native);
    expect(w.__zlEvalShim).toBe(true);
  });

  it("wraps Function in the page realm when eval-shim-proxy is on", () => {
    const { w, nativeFun } = makePaneWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on");
    expect(w.Function).not.toBe(nativeFun);
  });

  it("installs the ancestor stand-in for a cross-origin parent with a virtual origin", () => {
    const { w } = makePaneWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on");
    const anc = w.__zlAnc as Record<string, unknown> | undefined;
    expect(anc).toBeDefined();
    expect(anc?.top).toBe(anc);
    expect(anc?.parent).toBe(anc);
    const loc = anc?.location as Record<string, unknown>;
    expect(loc.href).toBe("https://accounts.google.com/");
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.host).toBe("accounts.google.com");
    expect(loc.hostname).toBe("accounts.google.com");
    expect(loc.pathname).toBe("/");
  });

  it("stays fail-closed for a cross-origin parent without a virtual origin", () => {
    const { w } = makePaneWin();
    delete w.__zlVO;
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on");
    expect(w.__zlAnc).toBeUndefined();
  });

  it("materializes the stand-in once the async virtual origin lands", () => {
    const { w } = makePaneWin();
    delete w.__zlVO;
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on");
    expect(w.__zlAnc).toBeUndefined();
    w.__zlVO = "https://accounts.google.com";
    const anc = w.__zlAnc as Record<string, unknown> | undefined;
    expect(anc).toBeDefined();
    const loc = anc?.location as Record<string, unknown>;
    expect(loc.href).toBe("https://accounts.google.com/");
    expect(loc.hostname).toBe("accounts.google.com");
  });

  it("routes pane eval strings through the sentinel renamer once the stand-in exists", () => {
    const { w, native } = makePaneWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on");
    const seen: Array<boolean | undefined> = [];
    Object.defineProperty(w, "__zlRG", { configurable: true, value: (js: string, _frame?: boolean, sentinel?: boolean) => {
      seen.push(sentinel);
      return sentinel ? js.replace(/\blocation\b/g, "__zl") : js;
    } });
    (w.eval as (s: string) => unknown)("location.hostname");
    expect(seen).toEqual([true]);
    expect(native).toHaveBeenCalledWith("__zl.hostname");
  });

  it("renames new Function bodies through the renamer in the pane realm", () => {
    const { w, nativeFun } = makePaneWin();
    applyEvalShim(w, "virtual", "off", "on", vi.fn(() => Promise.resolve()), "on", "on");
    Object.defineProperty(w, "__zlRG", { configurable: true, value: (js: string) => js.replace(/\blocation\b/g, "__zl") });
    const F = w.Function as (...a: unknown[]) => unknown;
    F("return location.hostname");
    expect(nativeFun).toHaveBeenCalledWith("return __zl.hostname");
  });

  it("delegates same-origin parent document and exposes ancestorOrigins on __zlAnc", () => {
    const fakeDoc = { URL: "https://accounts.google.com/v3/signin/identifier" };
    const parentZl = {
      href: "https://accounts.google.com/v3/signin/identifier",
      pathname: "/v3/signin/identifier",
      search: "",
      hash: "",
      ancestorOrigins: [],
    };
    const parentWin: Record<string, unknown> = {
      location: { href: "https://proxy.test/v3/signin/identifier", origin: "https://proxy.test", protocol: "https:", host: "proxy.test", hostname: "proxy.test", port: "", pathname: "/v3/signin/identifier", search: "", hash: "" },
      __zl: parentZl,
      document: fakeDoc,
      length: 1,
    };
    const w: Record<string, unknown> = {
      __zlVO: "https://accounts.google.com",
      parent: parentWin,
      top: parentWin,
      location: { href: "https://proxy.test/_/bscframe", origin: "https://proxy.test" },
      eval: (c: string) => c,
      Function,
      document: { currentScript: { src: "https://proxy.test/bootstrap-eval.js" } },
    };
    applyEvalShim(w, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");
    const anc = w.__zlAnc as Record<string, unknown>;
    expect(anc.document).toBe(fakeDoc);
    expect(anc.length).toBe(1);
    expect((anc.location as Record<string, unknown>).ancestorOrigins).toEqual([]);
    expect(anc.top).toBe(anc);
  });
});


describe("cross-realm TrustedScript re-rewriting for bscframe sentinel", () => {
  it("re-rewrites a parent-minted TrustedScript from original source with sentinel flags", () => {
    const mkTS = (code: string) => ({
      __ts: true,
      toString() { return code; },
    });
    const rg = (js: string, frame?: boolean, sentinel?: boolean) => {
      if (sentinel) return js.replace(/\btop\b/g, "__zlAnc");
      if (!frame) return js.replace(/\btop\b/g, "self");
      return js;
    };
    const parentWin: Record<string, unknown> = {
      __zl: { href: "https://accounts.google.com/v3/signin/identifier" },
      __zlRG: rg,
      eval: vi.fn(),
      trustedTypes: {
        isScript: (v: unknown) => !!(v && typeof v === "object" && "__ts" in v),
        createPolicy: (_n: string, rules: { createScript?: (s: string) => string }) => ({
          createScript: (s: string) => mkTS(rules.createScript ? rules.createScript(s) : s),
        }),
      },
      document: { currentScript: { src: "https://engine.host/bootstrap.js" } },
      location: { origin: "https://engine.host", href: "https://engine.host/v3/signin/identifier" },
    };
    applyEvalShim(parentWin, "virtual", "off", "off", () => Promise.resolve(), "on", "on", "off", undefined, "on");
    parentWin.__zlRG = rg;
    const pol = (parentWin.trustedTypes as { createPolicy: (n: string, r: unknown) => { createScript: (s: string) => unknown } })
      .createPolicy("AccountsSignInUi#html", { createScript: (x: string) => x });
    const ts = pol.createScript("top.location.href");
    expect(String(ts)).toBe("self.location.href");

    const childNativeEval = vi.fn((arg: unknown) => String(arg));
    const childWin: Record<string, unknown> = {
      parent: parentWin,
      __zl: { href: "https://accounts.google.com/_/bscframe", origin: "https://accounts.google.com" },
      __zlVO: "https://accounts.google.com",
      eval: childNativeEval,
      trustedTypes: {
        isScript: (v: unknown) => !!(v && typeof v === "object" && "__ts" in v),
        createPolicy: (_n: string, rules: { createScript?: (s: string) => string }) => ({
          createScript: (s: string) => mkTS(rules.createScript ? rules.createScript(s) : s),
        }),
      },
      document: { currentScript: { src: "https://engine.host/bootstrap.js" } },
      location: { origin: "https://engine.host", href: "https://engine.host/_/bscframe" },
    };
    applyEvalShim(childWin, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");
    const out = (childWin.__zlIEval as (a: unknown) => unknown)(ts);
    expect(out).toBe("__zlAnc.location.href");
  });

  it("returns zlLoc for anc.document.location and Symbol.for('__zlLocation')", () => {
    const parentLoc = {
      href: "https://proxy.test/v3/signin/identifier",
      origin: "https://proxy.test",
      protocol: "https:",
      host: "proxy.test",
      hostname: "proxy.test",
      port: "",
      pathname: "/v3/signin/identifier",
      search: "",
      hash: "",
    };
    const fakeDoc: Record<string, unknown> = {
      URL: "https://accounts.google.com/v3/signin/identifier",
      defaultView: null,
      location: parentLoc,
    };
    const parentWin: Record<string, unknown> = {
      location: parentLoc,
      __zl: {
        href: "https://accounts.google.com/v3/signin/identifier",
        pathname: "/v3/signin/identifier",
        search: "",
        hash: "",
        ancestorOrigins: [],
      },
      document: fakeDoc,
      length: 1,
    };
    fakeDoc.defaultView = parentWin;
    const w: Record<string, unknown> = {
      __zlVO: "https://accounts.google.com",
      parent: parentWin,
      top: parentWin,
      location: { href: "https://proxy.test/_/bscframe", origin: "https://proxy.test" },
      eval: (c: string) => c,
      Function,
      document: { currentScript: { src: "https://proxy.test/bootstrap-eval.js" } },
    };
    applyEvalShim(w, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");
    const anc = w.__zlAnc as Record<string, unknown>;
    const ancDoc = anc.document as Record<PropertyKey, unknown>;
    expect(ancDoc.location).toBe(anc.location);
    expect(ancDoc[Symbol.for("__zlLocation")]).toBe(anc.location);
    ancDoc.location = "https://accounts.google.com/next";
    expect(parentLoc.href).toBe("https://accounts.google.com/next");
  });

  it("sets Location.prototype on zlLoc so instanceof Location holds", () => {
    function FakeLocation() {}
    const parentLoc = {
      href: "https://proxy.test/v3/signin/identifier",
      origin: "https://proxy.test",
      protocol: "https:",
      host: "proxy.test",
      hostname: "proxy.test",
      port: "",
      pathname: "/v3/signin/identifier",
      search: "",
      hash: "",
    };
    const parentWin: Record<string, unknown> = {
      Location: FakeLocation,
      location: parentLoc,
      __zl: {
        href: "https://accounts.google.com/v3/signin/identifier",
        pathname: "/v3/signin/identifier",
        search: "",
        hash: "",
        ancestorOrigins: [],
      },
      document: {},
      length: 1,
    };
    const w: Record<string, unknown> = {
      __zlVO: "https://accounts.google.com",
      parent: parentWin,
      top: parentWin,
      location: { href: "https://proxy.test/_/bscframe", origin: "https://proxy.test" },
      eval: (c: string) => c,
      Function,
      document: { currentScript: { src: "https://proxy.test/bootstrap-eval.js" } },
    };
    applyEvalShim(w, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");
    const anc = w.__zlAnc as Record<string, unknown>;
    expect(anc.location instanceof (FakeLocation as unknown as { new(): object })).toBe(true);
  });

  it("reuses a cross-realm WeakMap on parentWin[Symbol.for('__zlTTOrig')] for bscframe re-rewriting", () => {
    const mkTS = (code: string) => ({ __ts: true, toString() { return code; } });
    const ts = mkTS("self.location.href");
    const foreignWM = vm.runInNewContext("new WeakMap()") as WeakMap<object, { src: string; frame: boolean; sentinel: boolean }>;
    expect(foreignWM instanceof WeakMap).toBe(false);
    foreignWM.set(ts, { src: "top.location.href", frame: false, sentinel: false });

    const rg = (js: string, _frame?: boolean, sentinel?: boolean) =>
      sentinel ? js.replace(/\btop\b/g, "__zlAnc") : js;
    const parentWin: Record<string, unknown> = {
      __zl: { href: "https://accounts.google.com/v3/signin/identifier" },
      __zlRG: rg,
      [Symbol.for("__zlTTOrig")]: foreignWM,
    };
    const childWin: Record<string, unknown> = {
      parent: parentWin,
      __zl: { href: "https://accounts.google.com/_/bscframe", origin: "https://accounts.google.com" },
      __zlVO: "https://accounts.google.com",
      eval: vi.fn((arg: unknown) => String(arg)),
      trustedTypes: {
        isScript: (v: unknown) => !!(v && typeof v === "object" && "__ts" in v),
        createPolicy: (_n: string, rules: { createScript?: (s: string) => string }) => ({
          createScript: (s: string) => mkTS(rules.createScript ? rules.createScript(s) : s),
        }),
      },
      document: { currentScript: { src: "https://engine.host/bootstrap.js" } },
      location: { origin: "https://engine.host", href: "https://engine.host/_/bscframe" },
    };
    applyEvalShim(childWin, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");
    const out = (childWin.__zlIEval as (a: unknown) => unknown)(ts);
    expect(out).toBe("__zlAnc.location.href");
    expect((parentWin as Record<PropertyKey, unknown>)[Symbol.for("__zlTTOrig")]).toBe(foreignWM);
  });

  it("forwards Symbol.for('__zlEval') through w.__zlAnc instead of returning undefined", () => {
    const parentEval = vi.fn((s: unknown) => "eval:" + String(s));
    const parentWin: Record<PropertyKey, unknown> = {
      location: { origin: "https://engine.host", href: "https://engine.host/v3/signin/identifier" },
      __zl: { href: "https://accounts.google.com/v3/signin/identifier", origin: "https://accounts.google.com" },
      [Symbol.for("__zlEval")]: parentEval,
      eval: parentEval,
    };
    const childWin: Record<PropertyKey, unknown> = {
      parent: parentWin,
      __zl: { href: "https://accounts.google.com/_/bscframe", origin: "https://accounts.google.com" },
      __zlVO: "https://accounts.google.com",
      eval: vi.fn((s: unknown) => String(s)),
      document: { currentScript: { src: "https://engine.host/bootstrap.js" } },
      location: { origin: "https://engine.host", href: "https://engine.host/_/bscframe" },
    };
    applyEvalShim(childWin, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");
    const anc = childWin.__zlAnc as Record<PropertyKey, unknown>;
    expect(anc[Symbol.for("__zlEval")]).toBe(parentEval);
  });

  it("preserves .prototype on constructors accessed through w.__zlAnc while binding non-constructors", () => {
    function FakeCtor() {}
    FakeCtor.prototype.kind = "ctor";
    const methodCalls: unknown[] = [];
    const obj: Record<PropertyKey, unknown> = {
      location: { origin: "https://engine.host", href: "https://engine.host/v3/signin/identifier" },
      __zl: { href: "https://accounts.google.com/v3/signin/identifier", origin: "https://accounts.google.com" },
      Object,
      FakeCtor,
      noProto: ({ m(this: unknown) { methodCalls.push(this); return this; } }).m,
    };
    const childWin: Record<PropertyKey, unknown> = {
      parent: obj,
      __zl: { href: "https://accounts.google.com/_/bscframe", origin: "https://accounts.google.com" },
      __zlVO: "https://accounts.google.com",
      eval: vi.fn((s: unknown) => String(s)),
      document: { currentScript: { src: "https://engine.host/bootstrap.js" } },
      location: { origin: "https://engine.host", href: "https://engine.host/_/bscframe" },
    };
    applyEvalShim(childWin, "virtual", "off", "on", () => Promise.resolve(), "on", "on", "on");
    const anc = childWin.__zlAnc as Record<PropertyKey, unknown>;
    expect(anc.Object).toBe(Object);
    expect((anc.Object as typeof Object).prototype).toBe(Object.prototype);
    expect(anc.FakeCtor).toBe(FakeCtor);
    expect((anc.FakeCtor as typeof FakeCtor).prototype.kind).toBe("ctor");
  });
});
