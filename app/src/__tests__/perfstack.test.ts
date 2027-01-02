import { describe, expect, it } from "vitest";

import { applyPerfStackShim } from "../bootstrap/perfstack";
import { EVAL_BRIDGE, isNativeMarked } from "../bootstrap/native";
import { recordMinted } from "../bootstrap/mint";
import { b64uEncode } from "../codec";

const ENGINE = "https://engine.example";
const VO = "https://accounts.google.com";

function makeWin() {
  const entries = [
    { name: `${ENGINE}/j/${b64uEncode(new TextEncoder().encode("https://accounts.google.com/_/bscframe"))}`, entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/j/notakeyedtoken!!`, entryType: "resource", toString() { return this.name; } },
    { name: "https://cdn.example/lib.js", entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/zl/AVeT0uG0tCBwzFC1hCq4ZL0jW8DXOIC6HPtqcg4Kbv5o`, entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/zlsw/navset?h=ATOyQYGBkiVXLGs1crrXX`, entryType: "resource", toString() { return this.name; } },
    { name: `${ENGINE}/x-web/x-web/assets/BbyB4wXk.js`, entryType: "resource", toString() { return this.name; } },
  ];
  const perf = {
    getEntries: () => entries.slice(),
    getEntriesByName: (n: string) => entries.filter((e) => e.name === n),
    getEntriesByType: (t: string) => entries.filter((e) => e.entryType === t),
  };
  const w: Record<string, unknown> = {
    location: { origin: ENGINE },
    __zlVO: VO,
    performance: perf,
    PerformanceObserver: class {
      constructor(public cb: (list: unknown, obs: unknown) => void) {}
    },
    Error,
  };
  return { w, entries };
}

describe("applyPerfStackShim", () => {
  it("is once per realm and non-enumerable", () => {
    const { w } = makeWin();
    applyPerfStackShim(w);
    applyPerfStackShim(w);
    expect(w.__zlPerfStack).toBe(true);
    expect(Object.keys(w)).not.toContain("__zlPerfStack");
  });

  it("relabels getEntries* names: decoded route kept, engine-internal dropped, path-shaped swapped, third-party untouched", () => {
    const { w } = makeWin();
    applyPerfStackShim(w);
    const perf = w.performance as {
      getEntries(): Array<{ name: string }>;
      getEntriesByType(t: string): Array<{ name: string }>;
    };
    const names = perf.getEntries().map((e: { name: string }) => e.name);

    expect(names).toEqual([
      "https://accounts.google.com/_/bscframe",
      "https://cdn.example/lib.js",
      `${VO}/x-web/x-web/assets/BbyB4wXk.js`,
    ]);
    expect(perf.getEntriesByType("resource").map((e: { name: string }) => e.name)).toEqual(names);
  });

  it("wraps PerformanceObserver callbacks' entry list (engine-internal dropped)", () => {
    const { w } = makeWin();
    applyPerfStackShim(w);
    let got: unknown;
    const PO = w.PerformanceObserver as new (cb: (l: unknown, o: unknown) => void) => unknown;
    const list = { getEntries: () => [{ name: `${ENGINE}/j/abc` }, { name: `${ENGINE}/zlsw/navset?h=x` }, { name: `${ENGINE}/x-web/a.js` }] };
    const obs = new PO((l) => { got = l; });
    (obs as unknown as { cb: (l: unknown, o: unknown) => void }).cb(list, obs);
    const out = (got as { getEntries(): Array<{ name: string }> }).getEntries();
    expect(out.map((e: { name: string }) => e.name)).toEqual([`${VO}/x-web/a.js`]);
  });

  it("rewrites engine-route URLs in Error.prepareStackTrace frames", () => {
    const { w } = makeWin();
    const E = w.Error as ErrorConstructor & { prepareStackTrace?: unknown };
    let seen: unknown;
    E.prepareStackTrace = (_e: Error, sites: Array<{ getFileName(): unknown }>) => {
      seen = sites.map((s) => s.getFileName());
      return "stack";
    };
    applyPerfStackShim(w);
    const site = {
      getFileName: () => `${ENGINE}/j/${b64uEncode(new TextEncoder().encode("https://accounts.google.com/x.js"))}`,
      toString() { return "at foo"; },
    };
    const out = (E.prepareStackTrace as (e: Error, s: unknown[]) => string)(new Error("boom"), [site]);
    expect(out).toBe("stack");
    expect(seen).toEqual(["https://accounts.google.com/x.js"]);
  });

  it("keeps engine-internal stack frames via origin swap, never dropped", () => {
    const { w } = makeWin();
    const E = w.Error as ErrorConstructor & { prepareStackTrace?: unknown };
    let seen: unknown;
    E.prepareStackTrace = (_e: Error, sites: Array<{ getFileName(): unknown }>) => {
      seen = sites.map((s) => s.getFileName());
      return "stack";
    };
    applyPerfStackShim(w);

    const site = { getFileName: () => `${ENGINE}/zl/opaque123`, toString() { return "at foo"; } };
    (E.prepareStackTrace as (e: Error, s: unknown[]) => string)(new Error("boom"), [site]);
    expect(seen).toEqual([`${VO}/zl/opaque123`]);
  });

  it("leaves a stack with no engine URLs to the previous formatter", () => {
    const { w } = makeWin();
    const E = w.Error as ErrorConstructor & { prepareStackTrace?: unknown };
    let calledWith: unknown;
    E.prepareStackTrace = (_e: Error, sites: unknown[]) => {
      calledWith = sites;
      return "native";
    };
    applyPerfStackShim(w);
    const site = { getFileName: () => "https://cdn.example/a.js", toString() { return "at a"; } };
    const out = (E.prepareStackTrace as (e: Error, s: unknown[]) => string)(new Error("x"), [site]);
    expect(out).toBe("native");
    expect(calledWith).toEqual([site]);
  });

  it("does nothing without the virtual origin marker (origin swap only when __zlVO exists)", () => {
    const { w } = makeWin();
    delete w.__zlVO;
    applyPerfStackShim(w);
    const perf = w.performance as { getEntries(): Array<{ name: string }> };
    const names = perf.getEntries().map((e: { name: string }) => e.name);

    expect(names).toEqual([
      "https://accounts.google.com/_/bscframe",
      "https://cdn.example/lib.js",
      `${ENGINE}/x-web/x-web/assets/BbyB4wXk.js`,
    ]);
  });
});

describe("perf entry names resolve a nav-prelude route", () => {
  it("exposes the prelude target, never the engine marker", () => {
    const entry = {
      name: `${ENGINE}/v3/signin/identifier/__zl_prel__/${encodeURIComponent("/_/bscframe")}`,
      entryType: "resource",
      toString() {
        return this.name;
      },
    };
    const perf = {
      getEntries: () => [entry],
      getEntriesByName: (n: string) => [entry].filter((e) => e.name === n),
      getEntriesByType: (t: string) => [entry].filter((e) => e.entryType === t),
    };
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: VO,
      performance: perf,
      PerformanceObserver: class {
        constructor(public cb: (list: unknown, obs: unknown) => void) {}
      },
      Error,
    };
    applyPerfStackShim(w);
    const perfShimmed = w.performance as { getEntries(): Array<{ name: string }> };
    expect(perfShimmed.getEntries().map((e) => e.name)).toEqual([`${VO}/_/bscframe`]);
  });
});

describe("perf entries keep the install-time eval bridge", () => {
  it("relabels a minted navset iframe after the bridge is deleted", () => {
    const route = "/zlsw/navset?h=testhandle&u=dGVzdA";
    const dest = "https://accounts.youtube.com/accounts/CheckConnection";
    const entry = { name: `${ENGINE}${route}`, entryType: "resource", initiatorType: "iframe" };
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: VO,
      performance: {
        getEntries: () => [entry],
        getEntriesByName: () => [entry],
        getEntriesByType: () => [entry],
      },
    };
    (w as Record<symbol, unknown>)[EVAL_BRIDGE] = {
      lookupMinted: (candidate: string) => candidate === route ? dest : null,
      anchorVirtual: () => undefined,
      NativeURL: URL,
      markNative: (fn: unknown) => fn,
      nativeGetter: () => undefined,
    };
    applyPerfStackShim(w);
    delete (w as Record<symbol, unknown>)[EVAL_BRIDGE];
    const entries = (w.performance as {
      getEntriesByType(type: string): Array<{ name: string; initiatorType: string }>;
    }).getEntriesByType("resource");
    expect(entries.map((item) => item.name)).toEqual([dest]);
    expect(entries[0].initiatorType).toBe("iframe");
  });
});

describe("perf stack text never names the engine origin", () => {
  it("maps engine URLs inside an eval frame to the virtual origin", () => {
    const fakeError = function () {} as unknown as { prepareStackTrace?: unknown };
    const site = {
      getFileName: () => `${ENGINE}/bootstrap.js`,
      toString: () => `eval at apply (${ENGINE}/bootstrap.js:8:7906), <anonymous>:1:1`,
    };
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: VO,
      Error: fakeError,
    };
    applyPerfStackShim(w);
    const prep = fakeError.prepareStackTrace as (e: unknown, s: unknown[]) => string;
    const rendered = prep({ name: "Error", message: "boom" }, [site]);
    expect(rendered).toContain(`${VO}/bootstrap.js`);
    expect(rendered).not.toContain("engine.example");
  });
});

describe("navigation timing entries on keyed routes are preserved", () => {
  it("relabels a keyed /zl/ navigation entry to the virtual URL instead of dropping it", () => {
    const nav = {
      name: `${ENGINE}/zl/AVeT0uG0tCBwzFC1hCq4ZL0jW8DXOIC6HPtqcg4Kbv5o`,
      entryType: "navigation",
      responseEnd: 42,
      domContentLoadedEventEnd: 88,
    };
    const perf = {
      getEntries: () => [nav],
      getEntriesByName: (n: string) => [nav].filter((e) => e.name === n),
      getEntriesByType: (t: string) => (t === "navigation" ? [nav] : []),
    };
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: "https://ic.px-cloud.net",
      __zl: { href: "https://ic.px-cloud.net/bd/sync.html?v=1" },
      performance: perf,
      Error,
    };
    applyPerfStackShim(w);
    const out = (w.performance as { getEntriesByType(t: string): Array<{ name: string; responseEnd: number }> }).getEntriesByType("navigation");
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe("https://ic.px-cloud.net/bd/sync.html?v=1");
    expect(out[0].responseEnd).toBe(42);
  });
});

describe("getEntriesByName and keyed minted cross-origin routes", () => {
  it("resolves getEntriesByName against virtual URLs and preserves serverTiming", () => {
    const mintedPath = "/zl/MINTED_TOKEN_TEST_1234567890";
    const crossDest = "https://fst-ec.px-cloud.net/?id=abc-123";
    recordMinted(mintedPath, crossDest);

    const sameOriginEntry = {
      name: `${ENGINE}/bd/auditor.js?v=1`,
      entryType: "resource",
      serverTiming: [{ name: "timings", description: "signed-payload" }],
      responseEnd: 55,
    };
    const crossOriginEntry = {
      name: `${ENGINE}${mintedPath}`,
      entryType: "resource",
      responseEnd: 120,
    };
    const entries = [sameOriginEntry, crossOriginEntry];
    const perf = {
      getEntries: () => entries.slice(),
      getEntriesByName: (n: string) => entries.filter((e) => e.name === n),
      getEntriesByType: (t: string) => entries.filter((e) => e.entryType === t),
    };
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: "https://ic.px-cloud.net",
      performance: perf,
      Error,
    };
    applyPerfStackShim(w);

    const p = w.performance as {
      getEntriesByName(n: string, t?: string): Array<{ name: string; serverTiming?: Array<{ description: string }>; responseEnd: number }>;
      getEntriesByType(t: string): Array<{ name: string }>;
    };

    const bySame = p.getEntriesByName("https://ic.px-cloud.net/bd/auditor.js?v=1");
    expect(bySame).toHaveLength(1);
    expect(bySame[0].name).toBe("https://ic.px-cloud.net/bd/auditor.js?v=1");
    expect(bySame[0].serverTiming?.[0].description).toBe("signed-payload");

    const byCross = p.getEntriesByName(crossDest, "resource");
    expect(byCross).toHaveLength(1);
    expect(byCross[0].name).toBe(crossDest);
    expect(byCross[0].responseEnd).toBe(120);

    expect(p.getEntriesByType("resource").map((e) => e.name)).toEqual([
      "https://ic.px-cloud.net/bd/auditor.js?v=1",
      crossDest,
    ]);
  });

  it("drops engine-owned frames from Error.stack instead of rewriting to virtual origin", () => {
    const raw = `Error: boom\n    at boot (${ENGINE}/bootstrap.js:10:2)\n    at app (${ENGINE}/j/${b64uEncode(new TextEncoder().encode("https://accounts.google.com/app.js"))}:5:1)`;
    const { w } = makeWin();
    class FakeError {
      constructor(public message: string) {}
    }
    Object.defineProperty(FakeError.prototype, "stack", {
      get: () => raw,
      configurable: true,
    });
    w.Error = FakeError;
    applyPerfStackShim(w);
    const out = Object.getOwnPropertyDescriptor(FakeError.prototype, "stack")!.get!.call(new FakeError("x"));
    expect(String(out)).not.toContain("bootstrap.js");
    expect(String(out)).toContain("https://accounts.google.com/app.js:5:1");
  });

  it("masks Error.prepareStackTrace and patches Performance.prototype", () => {
    const { w } = makeWin();
    class FakeError {}
    (FakeError as unknown as { prepareStackTrace?: unknown }).prepareStackTrace = (_e: Error, _s: unknown[]) => "custom";
    w.Error = FakeError;
    const perfProto: Record<string, unknown> = {
      getEntries: () => [{ name: `${ENGINE}/bootstrap.js`, entryType: "resource" }],
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    };
    w.Performance = { prototype: perfProto };
    w.performance = Object.create(perfProto);
    applyPerfStackShim(w);
    const prep = (FakeError as unknown as { prepareStackTrace?: unknown }).prepareStackTrace;
    expect(isNativeMarked(prep)).toBe(true);
    const entries = (perfProto.getEntries as () => unknown[]).call(w.performance);
    expect(entries).toEqual([]);
  });
});
