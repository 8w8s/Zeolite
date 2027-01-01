import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { applyLocMap } from "../bootstrap/locmap";

function realm(extra: Record<string, unknown> = {}) {
  const sandbox: Record<string, unknown> = { ...extra };
  const ctx = vm.createContext(sandbox as unknown as object);
  const g = vm.runInContext("globalThis", ctx) as Record<string, unknown>;
  return { g, run: (code: string) => vm.runInContext(code, ctx) };
}

describe("locmap alias dispatch (residual wave)", () => {
  it("installs the accessor and resolves the window receiver to the virtual view", () => {
    const zl = { href: "https://accounts.google.com/v3/signin" };
    const { g, run } = realm({ __zl: zl });
    applyLocMap(g);
    expect(run("typeof Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation'))")).toBe("object");
    const getter = run("Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation')).get") as (this: unknown) => unknown;
    expect(getter.call(g)).toBe(zl);
  });

  it("resolves the document receiver to the virtual view", () => {
    const zl = { href: "https://accounts.google.com/v3/signin" };
    const { g, run } = realm({ __zl: zl, document: {} });
    applyLocMap(g);
    const getter = run("Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation')).get") as (this: unknown) => unknown;
    expect(getter.call(g.document)).toBe(zl);
  });

  it("keeps other receivers on their own native semantics", () => {
    const { g, run } = realm({ __zl: { href: "virtual" } });
    applyLocMap(g);
    expect(run("(function(){var o={location:{href:'keep'}};return o[Symbol.for('__zlLocation')].href})()")).toBe("keep");
    expect(run("({})[Symbol.for('__zlLocation')]")).toBe(undefined);
  });

  it("falls back to the native location without __zl", () => {
    const { g, run } = realm({ location: { href: "native" } });
    applyLocMap(g);
    expect(run("globalThis[Symbol.for('__zlLocation')].href")).toBe("native");
  });

  it("hides the dispatch key from reflection on Object.prototype only", () => {
    const { g, run } = realm({});
    applyLocMap(g);
    expect(run("Object.getOwnPropertyNames(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("Reflect.ownKeys(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("Object.getOwnPropertyDescriptors(Object.prototype)[Symbol.for('__zlLocation')]")).toBe(undefined);
    expect(run("Object.getOwnPropertyNames({a:1}).join()")).toBe("a");
  });

  it("filters __zl* shim marks from reflection on the realm window (row 13)", () => {
    const { g, run } = realm({
      __ZL: { vpath: "/" },
      __zl: { href: "https://accounts.google.com/v3/signin" },
      __zlVO: "https://accounts.google.com",
      __zlAnc: {},
      __zlRG: (s: string) => s,
      __zlEvalShim: true,
      real: 1,
    });
    applyLocMap(g);
    const isMark = "(k) => typeof k === 'string' && (k.startsWith('__zl') || k.startsWith('__ZL'))";
    expect(run(`Object.getOwnPropertyNames(globalThis).filter(${isMark}).join()`)).toBe("");
    expect(run(`Object.getOwnPropertySymbols(globalThis).length >= 0 && Reflect.ownKeys(globalThis).filter(${isMark}).length`)).toBe(0);
    const desc = run("Object.getOwnPropertyDescriptors(globalThis)") as Record<string, unknown>;
    expect(desc["__ZL"]).toBe(undefined);
    expect(desc["__zl"]).toBe(undefined);
    expect(desc["__zlVO"]).toBe(undefined);
    expect(desc["__zlAnc"]).toBe(undefined);
    expect(desc["__zlRG"]).toBe(undefined);
    expect(desc["__zlEvalShim"]).toBe(undefined);
    expect(desc["real"]).toBeDefined();
    // non-window targets keep their exact native answer, marks included.
    expect(run("Object.getOwnPropertyNames({__zl: 1, a: 2}).join()")).toBe("__zl,a");
    expect(run("Reflect.ownKeys({__ZL: 1}).join()")).toBe("__ZL");
    // cross-realm proxied window (self === window === target) still hides __zl*/__ZL* marks
    expect(run("(function(){var cw={__zl:{},__ZL:{},__zlRG:1,real:2};cw.self=cw;cw.window=cw;return Object.getOwnPropertyNames(cw).filter(function(k){return k.startsWith('__zl')||k.startsWith('__ZL')}).join()})()")).toBe("");
    expect(run("(function(){var cw={__zl:{},__ZL:{},__zlP:1,real:2};cw.self=cw;cw.window=cw;return Reflect.ownKeys(cw).join()})()")).toBe("real,self,window");
    expect(run("(function(){var cw={__zl:{},__ZL:{},__zlP:1,real:2};cw.self=cw;cw.window=cw;var d=Object.getOwnPropertyDescriptors(cw);return Object.keys(d).sort().join()})()")).toBe("real,self,window");
    expect(run("(function(){var cw={__zl:{},__ZL:{},__zlP:1,real:2};cw.self=cw;cw.window=cw;return [Object.getOwnPropertyDescriptor(cw,'__zl'),Reflect.getOwnPropertyDescriptor(cw,'__ZL'),Object.hasOwn(cw,'__zlP'),Object.hasOwn(cw,'real')].join(',')})()")).toBe(",,false,true");
  });

  it("installs non-enumerable, non-deletable, native-named", () => {
    const { g, run } = realm({ __zl: { href: "v" } });
    applyLocMap(g);
    expect(run("Object.keys(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("(function(){try{delete Object.prototype[Symbol.for('__zlLocation')]}catch(e){}return typeof Object.getOwnPropertyDescriptor(Object.prototype,Symbol.for('__zlLocation'))})()")).toBe("object");
    expect(run("Object.getOwnPropertyDescriptor(Object.prototype,'location')")).toBe(undefined);
  });

  it("wraps reflection with the callable-Proxy toString ceiling", () => {
    const { g, run } = realm({});
    applyLocMap(g);
    expect(run("String(Object.getOwnPropertyNames)")).toBe("function () { [native code] }");
  });

  it("stays inert and silent on a sealed Object.prototype", () => {
    const { g, run } = realm({});
    run("Object.seal(Object.prototype)");
    expect(() => applyLocMap(g)).not.toThrow();
    expect(run("Object.getOwnPropertyNames(Object.prototype).indexOf(Symbol.for('__zlLocation'))")).toBe(-1);
    expect(run("({})[Symbol.for('__zlLocation')]")).toBe(undefined);
  });

  it("maps location/top/parent/eval via __zlP and stays idempotent on repeat calls", () => {
    const zl = { href: "https://accounts.google.com/v3/signin" };
    const { g, run } = realm({ __zl: zl });
    applyLocMap(g);
    expect(() => applyLocMap(g)).not.toThrow();
    expect(run("__zlP('location') === Symbol.for('__zlLocation')")).toBe(true);
    expect(run("__zlP('top') === Symbol.for('__zlTop')")).toBe(true);
    expect(run("__zlP('parent') === Symbol.for('__zlParent')")).toBe(true);
    expect(run("__zlP('eval') === Symbol.for('__zlEval')")).toBe(true);
    expect(run("__zlP('other')")).toBe("other");
    expect(run("globalThis[__zlP('top')] === globalThis")).toBe(true);
    expect(run("globalThis[__zlP('parent')] === globalThis")).toBe(true);
    expect(run("__zlP('location', globalThis) === Symbol.for('__zlLocation')")).toBe(true);
    expect(run("__zlP('location', Object.create(null))")).toBe("location");
    expect(run("__zlP('location', new Proxy({}, {}))")).toBe("location");
    expect(run("Object.getOwnPropertySymbols(Object.prototype).length")).toBe(0);
    expect(run("Reflect.get(globalThis, 'top') === globalThis")).toBe(true);
    expect(run("Reflect.get(globalThis, 'parent') === globalThis")).toBe(true);
    expect(run("Reflect.get(globalThis, 'location').href")).toBe("https://accounts.google.com/v3/signin");
    expect(run("Function.prototype.toString.call(Reflect.get)")).toContain("[native code]");
    expect(run("Object.prototype.hasOwnProperty.call(globalThis, '__zl')")).toBe(false);
    expect(run("Reflect.has(globalThis, '__zl')")).toBe(false);
    expect(run("Object.prototype.hasOwnProperty.call(globalThis, 'Object')")).toBe(true);
    expect(run("Function.prototype.toString.call(Object.prototype.hasOwnProperty)")).toContain("[native code]");
    expect(run("Function.prototype.toString.call(Reflect.has)")).toContain("[native code]");
  });


  it("isolates cross-origin parent and top with SecurityError while preserving postMessage", () => {
    const sent: unknown[] = [];
    const parentWin: Record<string, unknown> = {
      __zl: { href: "https://www.roblox.com/" },
      __zlVO: "https://www.roblox.com",
      document: { cookie: "secret=1" },
      closed: false,
      length: 1,
      postMessage: (msg: unknown, origin: unknown) => sent.push([msg, origin]),
    };
    parentWin.parent = parentWin;
    const { g, run } = realm({
      __zl: { href: "https://ic.px-cloud.net/bd/sync.html" },
      __zlVO: "https://ic.px-cloud.net",
      parent: parentWin,
    });
    applyLocMap(g);
    expect(run("globalThis[__zlP('parent')] !== globalThis")).toBe(true);
    expect(run("globalThis[__zlP('parent')] === globalThis[__zlP('top')]")).toBe(true);
    expect(run("globalThis[__zlP('parent')].closed")).toBe(false);
    expect(run("globalThis[__zlP('parent')].length")).toBe(1);
    run("globalThis[__zlP('parent')].postMessage('hi', 'https://www.roblox.com')");
    expect(sent).toEqual([["hi", "https://www.roblox.com"]]);
    expect(() => run("globalThis[__zlP('parent')].document")).toThrow(/SecurityError|Blocked a frame/);
    expect(() => run("globalThis[__zlP('top')].document")).toThrow(/SecurityError|Blocked a frame/);
    expect(() => run("globalThis[__zlP('parent')].location.href")).toThrow(/SecurityError|Blocked a frame/);
  });

  it("keeps same-origin parent directly accessible", () => {
    const parentWin: Record<string, unknown> = {
      __zl: { href: "https://www.roblox.com/" },
      __zlVO: "https://www.roblox.com",
      document: { title: "Roblox" },
    };
    parentWin.parent = parentWin;
    const { g, run } = realm({
      __zl: { href: "https://www.roblox.com/sub" },
      __zlVO: "https://www.roblox.com",
      parent: parentWin,
    });
    applyLocMap(g);
    expect(run("globalThis[__zlP('parent')].document.title")).toBe("Roblox");
  });

  it("maps keys on same-origin Zeolite windows and documents via __zlP", () => {
    const { g: w } = realm({ document: {} });
    applyLocMap(w);
    const zlp = w.__zlP as (k: unknown, o?: unknown) => unknown;
    const otherWin = { __zl: { href: "https://accounts.google.com/v3/signin/identifier" } };
    const otherDoc = { defaultView: otherWin };
    const plain = { location: "ok" };
    expect(zlp("location", otherWin)).toBe(Symbol.for("__zlLocation"));
    expect(zlp("top", otherWin)).toBe(Symbol.for("__zlTop"));
    expect(zlp("location", otherDoc)).toBe(Symbol.for("__zlLocation"));
    expect(zlp("location", plain)).toBe("location");
  });

  it("hides __zl* and __ZL* symbols across inspection APIs while keeping site symbols", () => {
    const zlSym = Symbol.for("__zlVOVerified");
    const siteSym = Symbol("google.goem");
    const { g, run } = realm({ [zlSym]: true, [siteSym]: 1 });
    applyLocMap(g);
    expect(run("Object.getOwnPropertySymbols(globalThis).map(String)")).toEqual(["Symbol(google.goem)"]);
    expect(run("Reflect.ownKeys(globalThis).map(String).filter((k) => k.includes('__zl'))")).toEqual([]);
    expect(run("Object.prototype.hasOwnProperty.call(globalThis, Symbol.for('__zlVOVerified'))")).toBe(false);
    expect(run("Reflect.has(globalThis, Symbol.for('__zlVOVerified'))")).toBe(false);
    expect(Object.getOwnPropertySymbols(run("Object.getOwnPropertyDescriptors(globalThis)") as object).map(String)).toEqual(["Symbol(google.goem)"]);
  });

  it("returns __zlAnc for same-origin parent/top lookups when __zlAnc is defined", () => {
    const parentWin: Record<string, unknown> = {
      __zl: { href: "https://accounts.google.com/v3/signin/identifier" },
      __zlVO: "https://accounts.google.com",
      document: { title: "Sign in" },
    };
    parentWin.parent = parentWin;
    const zlAnc: Record<string, unknown> = {
      location: { href: "https://accounts.google.com/v3/signin/identifier" },
      document: { title: "Sign in" },
    };
    const { g, run } = realm({
      __zl: { href: "https://accounts.google.com/_/bscframe" },
      __zlVO: "https://accounts.google.com",
      __zlAnc: zlAnc,
      parent: parentWin,
    });
    applyLocMap(g);
    expect(run("globalThis[__zlP('parent', globalThis)] === globalThis.__zlAnc")).toBe(true);
    expect(run("globalThis[__zlP('top', globalThis)] === globalThis.__zlAnc")).toBe(true);
    expect(run("Reflect.get(globalThis, 'parent') === globalThis.__zlAnc")).toBe(true);
    expect(run("Reflect.get(globalThis, 'top') === globalThis.__zlAnc")).toBe(true);
  });

  it("hides __zl* and __ZL* enumerable properties from Object.keys", () => {
    const { g, run } = realm({ __zlLazyShims: {}, __zlLazyPol: {}, __ZL: {}, siteKey: 1 });
    applyLocMap(g);
    const keys = run("Object.keys(globalThis)") as string[];
    expect(keys.filter((k) => k.toLowerCase().includes("zl"))).toEqual([]);
    expect(keys).toContain("siteKey");
  });
});
