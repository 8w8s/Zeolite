import { describe, expect, it } from "vitest";
import {
  RELOAD_GUARD_WINDOW_MS,
  installReloadGuard,
  reloadGuardVerdict,
} from "../bootstrap/vloc";
import { applyStorage } from "../bootstrap/storage";
import { hookSubcontext } from "../bootstrap/postmsg";

function fakeWindow() {
  const calls: string[] = [];
  let href = "https://e.test/a";
  class Location {
    reload(): void {
      calls.push("reload");
    }
  }
  const store = new Map<string, string>();
  const w: Record<string, unknown> = {
    Location,
    location: {
      get href(): string {
        return href;
      },
    },
    sessionStorage: {
      getItem: (k: string): string | null => store.get(k) ?? null,
      setItem: (k: string, v: string): void => {
        store.set(k, v);
      },
    },
  };
  const fire = (): void => new Location().reload();
  return { w, calls, store, fire, setHref: (h: string): void => { href = h; } };
}

describe("reloadGuardVerdict", () => {
  it("allows the first reload of a url", () => {
    expect(reloadGuardVerdict(null, "https://e.test/a", 1000)).toEqual({
      allow: true,
      next: { v: "https://e.test/a", t: 1000, n: 0 },
    });
  });

  it("refuses a repeat inside the window and counts it", () => {
    const first = reloadGuardVerdict(null, "https://e.test/a", 1000);
    const second = reloadGuardVerdict(first.next, "https://e.test/a", 10000);
    expect(second.allow).toBe(false);
    expect(second.next).toEqual({ v: "https://e.test/a", t: 1000, n: 1 });
  });

  it("allows again once the window has passed", () => {
    const first = reloadGuardVerdict(null, "https://e.test/a", 1000);
    const later = reloadGuardVerdict(first.next, "https://e.test/a", 1000 + RELOAD_GUARD_WINDOW_MS);
    expect(later.allow).toBe(true);
    expect(later.next.n).toBe(0);
  });

  it("allows a reload of another url", () => {
    const first = reloadGuardVerdict(null, "https://e.test/a", 1000);
    expect(reloadGuardVerdict(first.next, "https://e.test/b", 1500).allow).toBe(true);
  });
});

describe("installReloadGuard", () => {
  it("swallows the repeat of an unchanged url", () => {
    const { w, calls, store, fire } = fakeWindow();
    expect(installReloadGuard(w)).toBe(true);
    fire();
    fire();
    fire();
    expect(calls.length).toBe(1);
    const saved = JSON.parse(store.get("zl:reload-guard-v2") ?? "{}") as { n?: number };
    expect(saved.n).toBe(2);
  });

  it("lets a reload of a different url through", () => {
    const { w, calls, fire, setHref } = fakeWindow();
    installReloadGuard(w);
    fire();
    setHref("https://e.test/b");
    fire();
    expect(calls.length).toBe(2);
  });

  it("lets the engine self reload through and clears the flag", () => {
    const { w, calls, fire } = fakeWindow();
    installReloadGuard(w);
    fire();
    w.__zlSelfReload = true;
    fire();
    expect(calls.length).toBe(2);
    expect(w.__zlSelfReload).toBeUndefined();
  });

  it("ignores a boot record when refusing page reloads", () => {
    const { w, calls, store, fire } = fakeWindow();
    installReloadGuard(w);
    store.set("zl:reload-guard-v2", JSON.stringify({ v: "https://e.test/a", t: Date.now(), n: 0, s: "boot" }));
    fire();
    expect(calls.length).toBe(1);
  });

  it("refuses a reload another guard already recorded", () => {
    const { w, calls, store, fire } = fakeWindow();
    installReloadGuard(w);
    store.set("zl:reload-guard-v2", JSON.stringify({ v: "https://e.test/a", t: Date.now(), n: 1, s: "self" }));
    fire();
    expect(calls.length).toBe(0);
  });

  it("does not wrap the prototype twice", () => {
    const { w, calls, fire } = fakeWindow();
    installReloadGuard(w);
    installReloadGuard(w);
    fire();
    fire();
    expect(calls.length).toBe(1);
  });
});


describe("reload guard engine storage composition", () => {
  it("keeps records through scoped storage installation", () => {
    const { w, calls, store, fire } = fakeWindow();
    installReloadGuard(w);
    applyStorage(w, "p1:");
    fire();
    fire();
    expect(calls).toHaveLength(1);
    expect(store.has("p1:zl:reload-guard-v2")).toBe(true);
    expect(store.has("zl:reload-guard-v2")).toBe(false);
    expect((w.sessionStorage as Storage).getItem("zl:reload-guard-v2")).toBeNull();
  });

  it("inherits the parent prefix before early subframe vloc", () => {
    const parent = fakeWindow();
    applyStorage(parent.w, "p1:");
    const child = fakeWindow();
    child.setHref("https://e.test/frame");
    installReloadGuard(child.w);
    hookSubcontext(parent.w, child.w);
    applyStorage(child.w, "p1:");
    child.fire();
    child.fire();
    expect(child.calls).toHaveLength(1);
    expect(child.store.has("p1:zl:reload-guard-v2")).toBe(true);
    expect(child.store.has("zl:reload-guard-v2")).toBe(false);
  });

  it("leaves opaque realms without native engine storage", () => {
    const parent = fakeWindow();
    applyStorage(parent.w, "p1:");
    const child = fakeWindow();
    child.setHref("https://e.test/frame");
    installReloadGuard(child.w);
    hookSubcontext(parent.w, child.w, true);
    child.fire();
    const first = child.calls.length;
    child.fire();
    const second = child.calls.length - first;
    const unprefixed = child.store.has("zl:reload-guard-v2");
    expect({ first, second, unprefixed }).toEqual({ first: 1, second: 1, unprefixed: false });
    expect(child.store.has("p1:zl:reload-guard-v2")).toBe(false);
  });
});
