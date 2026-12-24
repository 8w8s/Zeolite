import { describe, expect, it } from "vitest";

import { applyPerfStackShim } from "../bootstrap/perfstack";

const ENGINE = "https://engine.example";
const VO = "https://accounts.google.com";

type Entry = Map<unknown, unknown> & { name: string };

function makeEntry(): Entry {
  const m = new Map() as Entry;
  m.name = `${ENGINE}/x-web/assets/receiver.js`;
  return m;
}

describe("perfstack proxy receiver (Illegal invocation)", () => {
  it("getEntries*: native accessors read through the proxy with the real receiver", () => {
    const entry = makeEntry();
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: VO,
      performance: {
        getEntries: () => [entry],
        getEntriesByName: () => [entry],
        getEntriesByType: () => [entry],
      },
    };
    applyPerfStackShim(w);
    const perf = w.performance as { getEntries(): Entry[] };
    const p = perf.getEntries()[0];
    expect(p.name).toBe(`${VO}/x-web/assets/receiver.js`);
    expect(() => p.size).not.toThrow();
    expect(p.size).toBe(0);
  });

  it("PerformanceObserver list: native accessors read through the wrapped list", () => {
    const entry = makeEntry();
    class PO {
      constructor(public cb: (list: unknown, obs: unknown) => void) {}
    }
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: VO,
      PerformanceObserver: PO,
    };
    applyPerfStackShim(w);
    const Wrapped = w.PerformanceObserver as new (cb: (l: unknown, o: unknown) => void) => PO;
    let seen: unknown;
    const obs = new Wrapped((list) => {
      seen = list;
    });
    obs.cb({ getEntries: () => [entry] }, obs);
    const list = seen as { getEntries(): Entry[] };
    const p = list.getEntries()[0];
    expect(p.name).toBe(`${VO}/x-web/assets/receiver.js`);
    expect(p.size).toBe(0);
  });

  it("prepareStackTrace CallSite proxy: native accessors read with the real receiver", () => {
    const cs = new Map() as Map<unknown, unknown> & { getFileName(): string };
    cs.getFileName = () => `${ENGINE}/x-web/assets/receiver.js`;
    let recorded: unknown[] = [];
    const E = function () {} as unknown as ErrorConstructor & { prepareStackTrace?: unknown };
    E.prepareStackTrace = (_err: Error, sites: unknown[]) => {
      recorded = sites;
      return "x";
    };
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: VO,
      Error: E,
    };
    applyPerfStackShim(w);
    const prep = E.prepareStackTrace as (err: Error, sites: unknown[]) => string;
    prep(new Error("boom"), [cs]);
    const p = recorded[0] as Map<unknown, unknown> & { getFileName(): string };
    expect(p.getFileName()).toBe(`${VO}/x-web/assets/receiver.js`);
    expect(p.size).toBe(0);
  });

  it("getEntries*: toJSON and JSON.stringify relabel name instead of leaking engine origin", () => {
    const entry = Object.assign(makeEntry(), {
      toJSON(this: { name: string }) {
        return { name: this.name, entryType: "resource", duration: 12 };
      },
    });
    const w: Record<string, unknown> = {
      location: { origin: ENGINE },
      __zlVO: VO,
      performance: {
        getEntries: () => [entry],
        getEntriesByName: () => [entry],
        getEntriesByType: () => [entry],
      },
    };
    applyPerfStackShim(w);
    const perf = w.performance as { getEntries(): Array<Entry & { toJSON(): { name: string; duration: number } }> };
    const p = perf.getEntries()[0];
    expect(p.toJSON().name).toBe(`${VO}/x-web/assets/receiver.js`);
    expect(p.toJSON().duration).toBe(12);
    expect(JSON.stringify(p)).not.toContain(ENGINE);
    expect(JSON.stringify(p)).toContain(`${VO}/x-web/assets/receiver.js`);
  });
});
