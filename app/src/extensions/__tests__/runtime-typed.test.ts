import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { TABS } from "../tabs";
import { ExtensionManager } from "../manager";
import { buildApi } from "../runtime";
import { ExtensionMessenger } from "../messaging";
import { ExtensionStorageArea } from "../storage";

const enc = new TextEncoder();

function pkg(name: string): Map<string, Uint8Array> {
  return new Map<string, Uint8Array>([
    ["manifest.json", enc.encode(JSON.stringify({ manifest_version: 3, name, version: "1.0" }))],
  ]);
}

async function apiFor(name: string) {
  const m = new ExtensionManager();
  await m.startup();
  const { id } = await m.installFiles(pkg(name + Math.random().toString(36).slice(2, 7)));
  const rec = m.get(id)!;
  const storage = {
    local: new ExtensionStorageArea(id, "local", "local"),
    sync: new ExtensionStorageArea(id, "sync", "sync"),
    session: new ExtensionStorageArea(id, "session", "session"),
  };
  const { browser } = buildApi(rec, { extensionId: id, context: "background", url: null }, { messenger: new ExtensionMessenger(), storage });
  return { m, id, browser: browser as Record<string, Record<string, unknown>> };
}

afterEach(() => {
  TABS.setDispatch(null);
  TABS.syncFromUi([]);
});

describe("runtime requestUpdateCheck / setUninstallURL", () => {
  it("answers no_update honestly", async () => {
    const { browser } = await apiFor("UpdCheck");
    await expect(
      (browser.runtime.requestUpdateCheck as () => Promise<{ status: string }>)(),
    ).resolves.toEqual({ status: "no_update" });
  });

  it("resolves setUninstallURL as a safe no-op", async () => {
    const { browser } = await apiFor("ByeUrl");
    const set = browser.runtime.setUninstallURL as (u?: unknown) => Promise<void>;
    await expect(set("https://bye.example/goodbye")).resolves.toBeUndefined();
    await expect(set()).resolves.toBeUndefined();
  });
});
