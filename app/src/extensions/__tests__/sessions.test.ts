import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { ExtensionManager } from "../manager";
import { buildApi } from "../runtime";
import { ExtensionMessenger } from "../messaging";
import { ExtensionStorageArea } from "../storage";
import { TABS } from "../tabs";
import { SESSIONS, MAX_SESSION_RESULTS } from "../sessions";
import type { TabsOp, UiTab } from "../tabs";

const enc = new TextEncoder();

function tab(id: number, url: string, extra: Partial<UiTab> = {}): UiTab {
  return { id, index: id - 1, url, title: "T" + id, active: false, windowId: 1, ...extra };
}

async function sessionsApi() {
  const m = new ExtensionManager();
  await m.startup();
  const { id } = await m.installFiles(
    new Map([
      [
        "manifest.json",
        enc.encode(
          JSON.stringify({
            manifest_version: 3,
            name: "Sess" + Math.random().toString(36).slice(2, 7),
            version: "1.0",
            permissions: ["sessions", "tabs"],
          }),
        ),
      ],
    ]),
  );
  const rec = m.get(id)!;
  const storage = {
    local: new ExtensionStorageArea(id, "local", "local"),
    sync: new ExtensionStorageArea(id, "sync", "sync"),
    session: new ExtensionStorageArea(id, "session", "session"),
  };
  const build = () => {
    const api = buildApi(
      rec,
      { extensionId: id, context: "background", url: null },
      { messenger: new ExtensionMessenger(), storage, manager: m },
    );
    const call = (path: string, ...args: unknown[]) => {
      const parts = path.split(".");
      let obj: Record<string, unknown> = api.browser;
      for (const p of parts.slice(0, -1)) obj = obj[p] as Record<string, unknown>;
      const key = parts[parts.length - 1];
      return (obj[key] as (...a: unknown[]) => unknown).apply(obj, args);
    };
    return { api, call };
  };
  const built = build();
  return { api: built.api, call: built.call, id, rebuild: build };
}

describe("sessions (#519)", () => {
  beforeEach(async () => {
    await SESSIONS.clearForTests();
    SESSIONS.resetForTests();
    TABS.setDispatch(null);
    TABS.syncFromUi([]);
  });

  it("records a closed tab, ignores a sync that empties the list", async () => {
    const { call } = await sessionsApi();
    TABS.syncFromUi([tab(1, "https://a.example/"), tab(2, "https://b.example/")]);
    TABS.syncFromUi([]);
    expect(await call("sessions.getRecentlyClosed")).toEqual([]);

    TABS.syncFromUi([tab(1, "https://a.example/"), tab(2, "https://b.example/")]);
    TABS.syncFromUi([tab(1, "https://a.example/")]);
    const list = (await call("sessions.getRecentlyClosed")) as Array<{ tab: { url: string; id: number } }>;
    expect(list.length).toBe(1);
    expect(list[0].tab.url).toBe("https://b.example/");
    expect(list[0].tab.id).toBe(2);
  });

  it("caps the list at MAX_SESSION_RESULTS and honours maxResults", async () => {
    const { call } = await sessionsApi();
    const live = [tab(1000, "https://keep.example/")];
    TABS.syncFromUi(live);
    for (let i = 1; i <= 30; i++) {
      TABS.syncFromUi([...live, tab(i, "https://x" + i + ".example/")]);
      TABS.syncFromUi(live);
    }
    const all = (await call("sessions.getRecentlyClosed")) as unknown[];
    expect(all.length).toBe(MAX_SESSION_RESULTS);
    const two = (await call("sessions.getRecentlyClosed", 2)) as unknown[];
    expect(two.length).toBe(2);
    const obj = (await call("sessions.getRecentlyClosed", { maxResults: 3 })) as unknown[];
    expect(obj.length).toBe(3);
  });

  it("restores through the tab host and answers the new tab", async () => {
    const { call } = await sessionsApi();
    const opened: string[] = [];
    TABS.setDispatch((op: TabsOp) => {
      if (op.op !== "create") return;
      const url = String((op.props ?? {}).url ?? "");
      opened.push(url);
      const t = tab(99, url, { active: true, nonce: op.nonce });
      queueMicrotask(() => TABS.syncFromUi([tab(1, "https://keep.example/"), t]));
    });
    TABS.syncFromUi([tab(1, "https://keep.example/"), tab(2, "https://gone.example/")]);
    TABS.syncFromUi([tab(1, "https://keep.example/")]);
    const restored = (await call("sessions.restore")) as { tab: { id: number; url: string } };
    expect(opened).toEqual(["https://gone.example/"]);
    expect(restored.tab.id).toBe(99);
    expect(restored.tab.url).toBe("https://gone.example/");
    expect(await call("sessions.getRecentlyClosed")).toEqual([]);
    await expect(call("sessions.restore")).rejects.toThrow(/no recently closed/);
    TABS.syncFromUi([tab(1, "https://keep.example/"), tab(2, "https://gone2.example/")]);
    TABS.syncFromUi([tab(1, "https://keep.example/")]);
    await expect(call("sessions.restore", "zl-bogus")).rejects.toThrow(/no such closed session/);
  });

  it("forgets a closed tab and rejects unknown sessions", async () => {
    const { call } = await sessionsApi();
    TABS.syncFromUi([tab(1, "https://a.example/"), tab(2, "https://b.example/")]);
    TABS.syncFromUi([tab(1, "https://a.example/")]);
    const list = (await call("sessions.getRecentlyClosed")) as Array<{ sessionId: string }>;
    await call("sessions.forgetClosedTab", 1, list[0].sessionId);
    expect(await call("sessions.getRecentlyClosed")).toEqual([]);
    await expect(call("sessions.forgetClosedTab", 1, "zl-bogus")).rejects.toThrow(/no such closed tab/);
    await expect(call("sessions.forgetClosedWindow", "zl-bogus")).rejects.toThrow(/no such closed window/);
  });

  it("keeps tab and window values, dropping them with the tab", async () => {
    const { call } = await sessionsApi();
    TABS.syncFromUi([tab(1, "https://a.example/")]);
    expect(await call("sessions.getTabValue", 1, "k")).toBeUndefined();
    await call("sessions.setTabValue", 1, "k", { a: 1 });
    expect(await call("sessions.getTabValue", 1, "k")).toEqual({ a: 1 });
    await call("sessions.removeTabValue", 1, "k");
    expect(await call("sessions.getTabValue", 1, "k")).toBeUndefined();

    await call("sessions.setWindowValue", 1, "w", [1, 2]);
    expect(await call("sessions.getWindowValue", 1, "w")).toEqual([1, 2]);
    await call("sessions.removeWindowValue", 1, "w");
    expect(await call("sessions.getWindowValue", 1, "w")).toBeUndefined();

    await expect(call("sessions.getTabValue", 7, "k")).rejects.toThrow(/no such tab/);
    await expect(call("sessions.getWindowValue", 9, "k")).rejects.toThrow(/no such window/);
    await expect(call("sessions.setTabValue", 1, "k", () => 1)).rejects.toThrow(/JSON-serializable/);

    TABS.syncFromUi([tab(1, "https://a.example/"), tab(5, "https://fifth.example/")]);
    await call("sessions.setTabValue", 5, "doomed", "gone");
    TABS.syncFromUi([tab(1, "https://a.example/")]);
    TABS.syncFromUi([tab(1, "https://a.example/"), tab(5, "https://fifth.example/")]);
    expect(await call("sessions.getTabValue", 5, "doomed")).toBeUndefined();
  });

  it("persists values across a reload of the registry", async () => {
    const { call, rebuild } = await sessionsApi();
    TABS.syncFromUi([tab(1, "https://a.example/")]);
    await call("sessions.setTabValue", 1, "keep", "yes");
    await SESSIONS.flushForTests();
    SESSIONS.resetForTests();
    const again = rebuild();
    TABS.syncFromUi([tab(1, "https://a.example/")]);
    expect(await again.call("sessions.getTabValue", 1, "keep")).toBe("yes");
  });

  it("mounts only with the permission and never claims getDevices", async () => {
    const { api } = await sessionsApi();
    const ns = api.browser.sessions as Record<string, unknown>;
    expect(ns).toBeTruthy();
    expect(ns.MAX_SESSION_RESULTS).toBe(MAX_SESSION_RESULTS);
    expect(ns.getDevices).toBeUndefined();
    expect(typeof (ns.onChanged as { addListener?: unknown }).addListener).toBe("function");
  });
});
