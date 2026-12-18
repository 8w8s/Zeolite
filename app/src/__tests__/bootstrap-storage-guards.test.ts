import { describe, expect, it } from "vitest";
import { applyStorage } from "../bootstrap/storage";

function fakeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    key: (i) => [...m.keys()][i] ?? null,
  } as Storage;
}

const ENGINE_KEYS = [
  "zl:reload-guard",
  "zl:reload-guard-v2",
  "zl:page-reload",
  "zl:navreplace",
  "zl:railfix",
  "zlUpd",
  "__zl-name",
];

function harness() {
  const w: Record<string, unknown> = {};
  const real = fakeStorage();
  w.localStorage = real;
  w.sessionStorage = fakeStorage();
  const st = applyStorage(w, "p1");
  return { w, real, scoped: st.scopedLocal! };
}

describe("engine storage keys stay out of every enumeration surface (#272)", () => {
  it("keeps every guard out of keys, length, in and descriptor lookups", () => {
    const { real, scoped } = harness();
    for (const k of ENGINE_KEYS) real.setItem("p1" + k, "v");
    const rec = scoped as unknown as Record<string, unknown>;
    for (const k of ENGINE_KEYS) {
      expect(k in scoped).toBe(false);
      expect(rec[k]).toBe(undefined);
      expect(Object.getOwnPropertyDescriptor(scoped, k)).toBeUndefined();
    }
    expect(scoped.length).toBe(0);
    expect(Object.keys(scoped)).toEqual([]);
    expect(scoped.key(0)).toBe(null);
  });

  it("clear() keeps engine guards and never touches other prefixes", () => {
    const { real, scoped } = harness();
    scoped.setItem("theme", "dark");
    real.setItem("p1zl:reload-guard-v2", "guard");
    real.setItem("p1__zl-name", "named");
    real.setItem("other:key", "not mine");
    scoped.clear();
    expect(real.getItem("p1zl:reload-guard-v2")).toBe("guard");
    expect(real.getItem("p1__zl-name")).toBe("named");
    expect(real.getItem("other:key")).toBe("not mine");
    expect(scoped.getItem("theme")).toBe(null);
    expect(scoped.length).toBe(0);
  });
});

