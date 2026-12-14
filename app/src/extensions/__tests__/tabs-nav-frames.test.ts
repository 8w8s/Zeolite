import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { extensions } from "../manager";
import { buildApi } from "../runtime";
import { ExtensionMessenger } from "../messaging";
import { ExtensionStorageArea } from "../storage";
import { TABS } from "../tabs";
import type { TabsOp } from "../tabs";

const enc = new TextEncoder();

async function apiFor(name: string, perms: string[], hosts: string[] = ["<all_urls>"]) {
  await extensions.startup();
  const { id } = await extensions.installFiles(
    new Map([
      [
        "manifest.json",
        enc.encode(
          JSON.stringify({
            manifest_version: 3,
            name: name + " " + Math.random().toString(36).slice(2, 7),
            version: "1.0",
            permissions: perms,
            host_permissions: hosts,
          }),
        ),
      ],
    ]),
  );
  const rec = extensions.get(id)!;
  const storage = {
    local: new ExtensionStorageArea(id, "local", "local"),
    sync: new ExtensionStorageArea(id, "sync", "sync"),
    session: new ExtensionStorageArea(id, "session", "session"),
  };
  return buildApi(rec, { extensionId: id, id, context: "background", url: null }, { messenger: new ExtensionMessenger(), storage });
}

afterEach(() => {
  TABS.setDispatch(null);
  TABS.syncFromUi([]);
});

describe("tabs shell verbs (#518)", () => {
  it("dispatches reload, back and forward for a known tab and refuses an unknown one", async () => {
    TABS.syncFromUi([{ id: 5, index: 0, url: "https://target.example/page", title: "t", active: true }]);
    const got: TabsOp[] = [];
    TABS.setDispatch((op) => got.push(op));
    const api = await apiFor("NavVerbs", ["tabs"]);
    const tabs = api.browser.tabs as {
      reload: (id?: number) => void;
      goBack: (id?: number) => void;
      goForward: (id?: number) => void;
    };
    tabs.reload(5);
    tabs.goBack(5);
    tabs.goForward(5);
    expect(got).toEqual([
      { op: "reload", tabId: 5 },
      { op: "back", tabId: 5 },
      { op: "forward", tabId: 5 },
    ]);
    expect(() => tabs.reload(999)).toThrow(/Invalid tab ID/);
  });

  it("says so when no tab host is attached instead of pretending", async () => {
    TABS.syncFromUi([{ id: 5, index: 0, url: "https://target.example/page", title: "t", active: true }]);
    const api = await apiFor("NavNoHost", ["tabs"]);
    const tabs = api.browser.tabs as { reload: () => void };
    expect(() => tabs.reload()).toThrow(/no tab host/);
  });
});

describe("webNavigation frame queries (#524)", () => {
  it("answers frame 0 as the only frame and null for any other frame id", async () => {
    TABS.syncFromUi([{ id: 6, index: 0, url: "https://target.example/page", title: "t", active: true }]);
    const api = await apiFor("NavFrames", ["webNavigation"]);
    const wn = api.browser.webNavigation as {
      getFrame: (d: { tabId: number; frameId?: number }) => Promise<Record<string, unknown> | null>;
      getAllFrames: (d: { tabId: number }) => Promise<Array<Record<string, unknown>>>;
    };
    expect(await wn.getFrame({ tabId: 6, frameId: 0 })).toMatchObject({
      tabId: 6,
      frameId: 0,
      parentFrameId: -1,
      url: "https://target.example/page",
    });
    expect(await wn.getFrame({ tabId: 6, frameId: 2 })).toBe(null);
    expect(await wn.getAllFrames({ tabId: 6 })).toHaveLength(1);
    expect(await wn.getAllFrames({ tabId: 404 })).toEqual([]);
  });

  it("hides a tab the extension cannot see, and requires a tab id", async () => {
    TABS.syncFromUi([{ id: 7, index: 0, url: "https://secret.example/page", title: "s", active: true }]);
    const api = await apiFor("NavFramesScoped", ["webNavigation"], ["https://allowed.example/*"]);
    const wn = api.browser.webNavigation as {
      getFrame: (d: { tabId: number }) => Promise<unknown>;
    };
    expect(await wn.getFrame({ tabId: 7 })).toBe(null);
    await expect(wn.getFrame({} as { tabId: number })).rejects.toThrow(/tabId is required/);
  });
});
