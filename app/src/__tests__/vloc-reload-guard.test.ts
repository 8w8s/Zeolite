import { describe, expect, it } from "vitest";
import {
  RELOAD_GUARD_WINDOW_MS,
  patchReload,
  reloadGuardVerdict,
  type ReloadGuardEntry,
  type ReloadReport,
} from "../bootstrap/vloc";

function memoryStore() {
  let cur: ReloadGuardEntry | null = null;
  return {
    read: () => cur,
    write: (e: ReloadGuardEntry) => {
      cur = e;
    },
    get: () => cur,
  };
}

function fakeLocationProto() {
  const calls: string[] = [];
  const proto = {
    reload(this: unknown): void {
      calls.push("reload");
    },
  };
  return { proto, calls };
}

describe("reloadGuardVerdict", () => {
  it("allows the first reload of a url", () => {
    const v = reloadGuardVerdict(null, "https://e.test/a", 1000);
    expect(v.allow).toBe(true);
    expect(v.next).toEqual({ v: "https://e.test/a", t: 1000, n: 0 });
  });

  it("refuses a second reload of the same url inside the window", () => {
    const first = reloadGuardVerdict(null, "https://e.test/a", 1000);
    const second = reloadGuardVerdict(first.next, "https://e.test/a", 1000 + 9000);
    expect(second.allow).toBe(false);
    expect(second.next.n).toBe(1);
    expect(second.next.t).toBe(1000);
  });

  it("counts repeats and allows again once the window has passed", () => {
    let e = reloadGuardVerdict(null, "https://e.test/a", 1000).next;
    e = reloadGuardVerdict(e, "https://e.test/a", 4000).next;
    e = reloadGuardVerdict(e, "https://e.test/a", 7000).next;
    expect(e.n).toBe(2);
    const later = reloadGuardVerdict(e, "https://e.test/a", 1000 + RELOAD_GUARD_WINDOW_MS);
    expect(later.allow).toBe(true);
    expect(later.next.n).toBe(0);
  });

  it("allows a reload of a different url", () => {
    const first = reloadGuardVerdict(null, "https://e.test/a", 1000);
    const other = reloadGuardVerdict(first.next, "https://e.test/b", 1500);
    expect(other.allow).toBe(true);
  });
});

describe("patchReload", () => {
  it("swallows the repeat and reports it with the stack", () => {
    const { proto, calls } = fakeLocationProto();
    const store = memoryStore();
    const reports: ReloadReport[] = [];
    let clock = 1000;
    expect(
      patchReload(proto, () => "https://e.test/a", store, (r) => reports.push(r), () => false, 60000, () => clock),
    ).toBe(true);
    const loc = proto as unknown as { reload(): void };
    loc.reload();
    clock = 12000;
    loc.reload();
    loc.reload();
    expect(calls.length).toBe(1);
    expect(reports.length).toBe(3);
    expect(reports[0].allowed).toBe(true);
    expect(reports[1].allowed).toBe(false);
    expect(reports[2].n).toBe(2);
    expect(reports[1].stack.length).toBeGreaterThan(0);
  });

  it("lets the engine self reload through the bypass", () => {
    const { proto, calls } = fakeLocationProto();
    const store = memoryStore();
    let engine = false;
    patchReload(proto, () => "https://e.test/a", store, () => {}, () => engine);
    const loc = proto as unknown as { reload(): void };
    loc.reload();
    loc.reload();
    expect(calls.length).toBe(1);
    engine = true;
    loc.reload();
    expect(calls.length).toBe(2);
  });

  it("returns false when the prototype has no reload", () => {
    const store = memoryStore();
    expect(patchReload({}, () => "u", store, () => {})).toBe(false);
  });
});
