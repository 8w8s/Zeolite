import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { ExtensionManager } from "../manager";
import { buildApi } from "../runtime";
import { ExtensionMessenger } from "../messaging";
import { ExtensionStorageArea } from "../storage";
import { COMMANDS, shortcutProblem } from "../commands";

const enc = new TextEncoder();

async function commandsApi(manifestExtra: Record<string, unknown> = {}) {
  const m = new ExtensionManager();
  await m.startup();
  const { id } = await m.installFiles(
    new Map([
      [
        "manifest.json",
        enc.encode(
          JSON.stringify({
            manifest_version: 3,
            name: "Cmd" + Math.random().toString(36).slice(2, 7),
            version: "1.0",
            permissions: [],
            commands: {
              "show-panel": { suggested_key: { default: "Ctrl+Shift+Y" }, description: "Show panel" },
              "no-key": { description: "No key" },
            },
            ...manifestExtra,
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

describe("commands (#519)", () => {
  beforeEach(() => {
    COMMANDS.resetForTests();
  });

  it("lists the manifest commands with their shortcuts", async () => {
    const { call } = await commandsApi();
    const all = (await call("commands.getAll")) as Array<{ name: string; description?: string; shortcut?: string }>;
    expect(all.map((c) => c.name)).toEqual(["show-panel", "no-key"]);
    expect(all[0].description).toBe("Show panel");
    expect(all[0].shortcut).toBe("Ctrl+Shift+Y");
    expect(all[1].shortcut).toBeUndefined();
  });

  it("updates and resets a shortcut, firing onChanged each time", async () => {
    const { api, call } = await commandsApi();
    let changed = 0;
    (api.browser.commands as Record<string, any>).onChanged.addListener(() => {
      changed += 1;
    });
    await call("commands.update", { name: "no-key", shortcut: "Alt+Shift+9" });
    let all = (await call("commands.getAll")) as Array<{ shortcut?: string }>;
    expect(all[1].shortcut).toBe("Alt+Shift+9");
    await call("commands.update", { name: "no-key", shortcut: "" });
    all = (await call("commands.getAll")) as Array<{ shortcut?: string }>;
    expect(all[1].shortcut).toBeUndefined();
    await call("commands.update", { name: "no-key", shortcut: "Alt+8" });
    await call("commands.reset", "no-key");
    all = (await call("commands.getAll")) as Array<{ shortcut?: string }>;
    expect(all[1].shortcut).toBeUndefined();
    expect(changed).toBe(4);
  });

  it("rejects unknown names and malformed chords", async () => {
    const { call } = await commandsApi();
    await expect(call("commands.update", { name: "nope", shortcut: "Alt+1" })).rejects.toThrow(/no command named/);
    await expect(call("commands.update", { name: "show-panel", shortcut: "Shift+Y" })).rejects.toThrow(/Ctrl, Alt/);
    await expect(call("commands.update", { name: "show-panel", shortcut: "Ctrl+Bogus" })).rejects.toThrow(/unknown key/);
    await expect(call("commands.update", { name: "show-panel", shortcut: "Ctrl+Alt+Shift+K+J" })).rejects.toThrow(/joined by/);
    await expect(call("commands.reset", "nope")).rejects.toThrow(/no command named/);
  });

  it("keeps the override across a reload of the registry", async () => {
    const first = await commandsApi();
    await first.call("commands.update", { name: "no-key", shortcut: "Alt+7" });
    await COMMANDS.flushForTests();
    COMMANDS.resetForTests();
    const second = first.rebuild();
    const all = (await second.call("commands.getAll")) as Array<{ shortcut?: string }>;
    expect(all[1].shortcut).toBe("Alt+7");
  });

  it("registers onCommand without ever dispatching it and hides openShortcutSettings", async () => {
    const { api } = await commandsApi();
    const ns = api.browser.commands as Record<string, any>;
    let fired = 0;
    ns.onCommand.addListener(() => {
      fired += 1;
    });
    expect(ns.onCommand.hasListener(ns.onCommand)).toBe(false);
    expect(fired).toBe(0);
    expect(ns.openShortcutSettings).toBeUndefined();
  });

  it("classifies shortcut grammar the way Firefox documents it", () => {
    expect(shortcutProblem("")).toBeNull();
    expect(shortcutProblem("Ctrl+Shift+Y")).toBeNull();
    expect(shortcutProblem("Command+MacCtrl+F5")).toBeNull();
    expect(shortcutProblem("Ctrl+Shift+Y+Z")).not.toBeNull();
    expect(shortcutProblem("Shift")).not.toBeNull();
    expect(shortcutProblem("Ctrl")).not.toBeNull();
    expect(shortcutProblem("Ctrl+Ctrl+Y")).not.toBeNull();
    expect(shortcutProblem("Hyper+Y")).not.toBeNull();
  });
});
