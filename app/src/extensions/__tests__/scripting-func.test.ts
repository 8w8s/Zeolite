import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionManager, extensions } from "../manager";
import { buildApi } from "../runtime";
import { ExtensionMessenger } from "../messaging";
import { ExtensionStorageArea } from "../storage";
import { SCRIPTING, type ScriptingMessage } from "../scripting";
import { LISTENER_SOURCE } from "../scripting";
import { TABS } from "../tabs";
import { REGISTRATIONS } from "../registrations";
import { openDb, idbPut, STORE_CSREG } from "../idb";

const enc = new TextEncoder();

function pkg(name: string, hostPermissions: string[]): Map<string, Uint8Array> {
  return new Map([
    [
      "manifest.json",
      enc.encode(
        JSON.stringify({
          manifest_version: 3,
          name,
          version: "1.0",
          permissions: ["scripting"],
          host_permissions: hostPermissions,
        }),
      ),
    ],
    ["inject.js", enc.encode("1 + 1;")],
  ]);
}

async function apiFor(name: string, hostPermissions = ["<all_urls>"]) {

  await extensions.startup();
  const { id } = await extensions.installFiles(pkg(name, hostPermissions));
  const rec = extensions.get(id)!;
  const storage = {
    local: new ExtensionStorageArea(id, "local", "local"),
    sync: new ExtensionStorageArea(id, "sync", "sync"),
    session: new ExtensionStorageArea(id, "session", "session"),
  };
  const api = buildApi(
    rec,
    { extensionId: id, id, context: "background", url: null },
    { messenger: new ExtensionMessenger(), storage },
  );
  return { id, api };
}

interface Captured {
  msg: ScriptingMessage;
  port: MessagePort | null;
}

const capturedDispatch: Captured[] = [];

function captureDispatch(): void {
  SCRIPTING.setDispatch((msg, port) => {
    capturedDispatch.push({ msg, port });
  });
}

afterEach(() => {
  REGISTRATIONS.resetForTests();
  SCRIPTING.setDispatch(null);
  capturedDispatch.length = 0;
  TABS.syncFromUi([]);
  vi.useRealTimers();
});

function seedTab(): void {
  TABS.syncFromUi([{ id: 9, index: 9, url: "https://target.example/page", title: "t9", active: true }]);
}

describe("scripting.executeScript func injection (#517)", () => {
  it("serializes the function, transfers args, and resolves the page's results", async () => {
    seedTab();
    captureDispatch();
    const { id, api } = await apiFor("FuncInject");
    void id;
    const scripting = (api.browser.scripting as {
      executeScript: (inj: Record<string, unknown>) => Promise<Array<{ result?: unknown; error?: string; frameId: number }>>;
    });
    const p = scripting.executeScript({
      target: { tabId: 9 },
      func: (x: number) => ({ got: x * 2, even: x % 2 === 0 }),
      args: [21],
    });
    expect(capturedDispatch).toHaveLength(1);
    const { msg, port } = capturedDispatch[0];
    expect(msg.wantResult).toBe(true);
    expect(msg.func).toContain("got:");
    expect(msg.args).toEqual([21]);

    port!.postMessage({ results: [{ result: { got: 42, even: true } }] });
    const results = await p;
    expect(results).toEqual([{ result: { got: 42, even: true }, frameId: 0 }]);
  });

  it("captures the file's completion value and delivers errors as entries", async () => {
    seedTab();
    captureDispatch();
    const { api } = await apiFor("FileInject");
    const scripting = api.browser.scripting as {
      executeScript: (inj: Record<string, unknown>) => Promise<Array<{ result?: unknown; error?: string; frameId: number }>>;
    };
    const p = scripting.executeScript({ target: { tabId: 9 }, files: ["/inject.js"] });

    await vi.waitFor(() => {
      if (capturedDispatch.length !== 1) throw new Error("dispatch not captured yet");
    });
    const { msg, port } = capturedDispatch[0];
    expect(msg.js).toEqual(["1 + 1;"]);
    expect(msg.func).toBeUndefined();
    port!.postMessage({ results: [{ result: 2 }, { error: "boom: reference error" }] });
    const results = await p;
    expect(results[0]).toEqual({ result: 2, frameId: 0 });
    expect(results[1]).toEqual({ error: "boom: reference error", frameId: 0 });
  });

  it("rejects when no scripting listener answers, instead of faking success", async () => {
    seedTab();
    captureDispatch();
    const { api } = await apiFor("SilentPage");

    vi.useFakeTimers();
    const scripting = api.browser.scripting as {
      executeScript: (inj: Record<string, unknown>) => Promise<unknown>;
    };
    const p = scripting.executeScript({ target: { tabId: 9 }, func: () => 1 });
    const expectation = expect(p).rejects.toThrow(/no scripting listener answered/);
    await vi.advanceTimersByTimeAsync(30000);
    await expectation;
  });
});

describe("scripting.executeScript validation (#517)", () => {
  it("rejects files+func, neither, non-serializable args, bad func, frame targeting and non-page worlds", async () => {
    seedTab();
    captureDispatch();
    const { api } = await apiFor("Validate");
    const scripting = api.browser.scripting as {
      executeScript: (inj: Record<string, unknown>) => Promise<unknown>;
      insertCSS: (inj: Record<string, unknown>) => Promise<void>;
    };
    await expect(
      scripting.executeScript({ target: { tabId: 9 }, files: ["/inject.js"], func: () => 1 }),
    ).rejects.toThrow(/cannot be combined/);
    await expect(scripting.executeScript({ target: { tabId: 9 } })).rejects.toThrow(/requires files or func/);
    await expect(
      scripting.executeScript({ target: { tabId: 9 }, func: () => 1, args: [() => "nope"] }),
    ).rejects.toThrow(/args must be structured-cloneable/);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(
      scripting.executeScript({ target: { tabId: 9 }, func: () => 1, args: [cyclic] }),
    ).rejects.toThrow(/structured-cloneable/);
    await expect(
      scripting.executeScript({ target: { tabId: 9 }, func: () => 1, args: [undefined] }),
    ).rejects.toThrow(/structured-cloneable/);
    await expect(
      scripting.executeScript({ target: { tabId: 9 }, func: 42 as unknown as () => void }),
    ).rejects.toThrow(/func must be a function/);
    await expect(
      scripting.executeScript({ target: { tabId: 9, allFrames: true }, files: ["/inject.js"] }),
    ).rejects.toThrow(/frame targeting/);
    await expect(
      scripting.executeScript({ target: { tabId: 9, frameIds: [0] }, files: ["/inject.js"] }),
    ).rejects.toThrow(/frame targeting/);
    await expect(
      scripting.executeScript({ target: { tabId: 9 }, files: ["/inject.js"], world: "USER_SCRIPT" }),
    ).rejects.toThrow(/world/);
    await expect(scripting.insertCSS({ target: { tabId: 9 }, func: () => 1 })).rejects.toThrow(
      /does not run scripts/,
    );
    await expect(
      scripting.executeScript({ target: { tabId: 999 }, files: ["/inject.js"] }),
    ).rejects.toThrow(/Invalid tab ID/);
    expect(capturedDispatch).toHaveLength(0);
  });

  it("keeps the permission boundary: no host permission, no injection", async () => {
    seedTab();
    captureDispatch();
    const { api } = await apiFor("NoHost", []);
    const scripting = api.browser.scripting as {
      executeScript: (inj: Record<string, unknown>) => Promise<unknown>;
    };
    await expect(
      scripting.executeScript({ target: { tabId: 9 }, files: ["/inject.js"] }),
    ).rejects.toThrow(/host permission/);
    expect(capturedDispatch).toHaveLength(0);
  });
});

describe("LISTENER_SOURCE reply protocol (#517)", () => {
  it("answers the transferred port once with results and keeps the trust checks", () => {
    expect(LISTENER_SOURCE).toContain("ev.ports[0].postMessage({ results: out })");
    expect(LISTENER_SOURCE).toContain("if (ev.source !== ctl) return;");
    expect(LISTENER_SOURCE).toContain("if (m.dest !== dest) return;");
    expect(LISTENER_SOURCE).toContain("runFunc");
  });
});

describe("scripting.removeCSS (#519 removal record)", () => {
  it("sends substituted package files as the removal record and resolves undefined", async () => {
    seedTab();
    captureDispatch();
    const { api } = await apiFor("RmCssFiles");
    const scripting = api.browser.scripting as { removeCSS: (inj: unknown) => Promise<void> };
    await expect(scripting.removeCSS({ target: { tabId: 9 }, files: ["/inject.js"] })).resolves.toBeUndefined();
    await vi.waitFor(() => {
      if (capturedDispatch.length !== 1) throw new Error("dispatch not captured yet");
    });
    expect(capturedDispatch[0].msg.removeCss).toEqual(["1 + 1;"]);
    expect(capturedDispatch[0].msg.css).toEqual([]);
    expect(capturedDispatch[0].msg.js).toEqual([]);
    expect(capturedDispatch[0].msg.wantResult).toBe(false);
    expect(capturedDispatch[0].port).toBeNull();
  });

  it("enforces the same permission, target and argument gates as insertCSS", async () => {
    seedTab();
    captureDispatch();
    const noGrant = await apiFor("RmCssNoGrant", []);
    await expect(
      (noGrant.api.browser.scripting as { removeCSS: (inj: unknown) => Promise<void> }).removeCSS({
        target: { tabId: 9 },
        files: ["/inject.js"],
      }),
    ).rejects.toThrow(/host permission/);
    const { api } = await apiFor("RmCssGates");
    const scripting = api.browser.scripting as { removeCSS: (inj: unknown) => Promise<void> };
    await expect(scripting.removeCSS({ target: { tabId: 9 }, func: () => {} })).rejects.toThrow(/does not run scripts/);
    await expect(scripting.removeCSS({ target: { tabId: 9 }, files: ["/nope.css"] })).rejects.toThrow(/file not found/);
    await expect(scripting.removeCSS({ target: { tabId: 444 }, files: ["/inject.js"] })).rejects.toThrow(/Invalid tab ID/);
    expect(capturedDispatch).toHaveLength(0);
  });
});

describe("scripting content-script registrations (#517)", () => {
  it("round-trips register, list, update and unregister through the registry", async () => {
    const { api } = await apiFor("CsReg");
    const scripting = api.browser.scripting as {
      registerContentScripts: (s: unknown) => Promise<void>;
      getRegisteredContentScripts: (f?: unknown) => Promise<Array<Record<string, unknown>>>;
      updateContentScripts: (s: unknown) => Promise<void>;
      unregisterContentScripts: (f?: unknown) => Promise<void>;
    };
    await scripting.registerContentScripts([
      { id: "a", matches: ["https://target.example/*"], js: ["/inject.js"], runAt: "document_start" },
    ]);
    let list = await scripting.getRegisteredContentScripts();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "a",
      matches: ["https://target.example/*"],
      js: ["/inject.js"],
      runAt: "document_start",
      persistAcrossSessions: true,
    });
    await scripting.updateContentScripts([{ id: "a", runAt: "document_end" }]);
    list = await scripting.getRegisteredContentScripts({ ids: ["a"] });
    expect(list[0].runAt).toBe("document_end");
    expect(list[0].js).toEqual(["/inject.js"]);
    await scripting.unregisterContentScripts({ ids: ["a"] });
    expect(await scripting.getRegisteredContentScripts()).toHaveLength(0);
  });

  it("refuses matches outside the granted hosts and keeps an existing spec on a rejected update", async () => {
    const { api } = await apiFor("CsRegHosts", ["https://allowed.example/*"]);
    const scripting = api.browser.scripting as {
      registerContentScripts: (s: unknown) => Promise<void>;
      getRegisteredContentScripts: (f?: unknown) => Promise<Array<Record<string, unknown>>>;
      updateContentScripts: (s: unknown) => Promise<void>;
    };
    await expect(
      scripting.registerContentScripts([
        { id: "outside", matches: ["https://other.example/*"], js: ["/inject.js"] },
      ]),
    ).rejects.toThrow(/host permission/);
    await scripting.registerContentScripts([
      { id: "inside", matches: ["https://allowed.example/page/*"], js: ["/inject.js"] },
    ]);
    await expect(
      scripting.updateContentScripts([
        { id: "inside", matches: ["https://other.example/*"], js: ["/inject.js"] },
      ]),
    ).rejects.toThrow(/host permission/);
    const list = await scripting.getRegisteredContentScripts({ ids: ["inside"] });
    expect(list[0].matches).toEqual(["https://allowed.example/page/*"]);

    const wild = await apiFor("CsRegWild", ["https://*.allowed.example/*"]);
    await expect(
      (wild.api.browser.scripting as { registerContentScripts: (s: unknown) => Promise<void> })
        .registerContentScripts([{ id: "sub", matches: ["https://a.allowed.example/*"], js: ["/inject.js"] }]),
    ).resolves.toBeUndefined();
  });

  it("hydrates persisted registrations when a manager starts", async () => {
    const { id } = await apiFor("CsRegHydrate", ["https://target.example/*"]);
    const db = await openDb();
    await idbPut(db, STORE_CSREG, id, {
      nextSeq: 1,
      scripts: [
        {
          id: "persisted",
          origin: "scripting",
          spec: {
            matches: ["https://target.example/*"],
            exclude_matches: [],
            include_globs: [],
            exclude_globs: [],
            js: ["/inject.js"],
            css: [],
            run_at: "document_idle",
            all_frames: false,
            match_about_blank: false,
          },
          persist: true,
          registeredAt: 1,
        },
      ],
    });
    REGISTRATIONS.resetForTests();
    expect(REGISTRATIONS.recordsFor(id)).toHaveLength(0);
    await new ExtensionManager().startup();
    expect(REGISTRATIONS.recordsFor(id).map((r) => r.id)).toEqual(["persisted"]);
  });

  it("drops registrations when the extension is uninstalled", async () => {
    const { id, api } = await apiFor("CsRegDrop", ["https://target.example/*"]);
    await (api.browser.scripting as { registerContentScripts: (s: unknown) => Promise<void> })
      .registerContentScripts([{ id: "drop", matches: ["https://target.example/*"], js: ["/inject.js"] }]);
    expect(REGISTRATIONS.recordsFor(id)).toHaveLength(1);
    await extensions.uninstall(id);
    expect(REGISTRATIONS.recordsFor(id)).toHaveLength(0);
  });

  it("refuses a registration with no id and one with no files", async () => {
    const { api } = await apiFor("CsRegBad");
    const scripting = api.browser.scripting as {
      registerContentScripts: (s: unknown) => Promise<void>;
    };
    await expect(
      scripting.registerContentScripts([{ matches: ["https://target.example/*"], js: ["/inject.js"] }]),
    ).rejects.toThrow(/require an id|requires an id/);
    await expect(
      scripting.registerContentScripts([{ id: "b", matches: ["https://target.example/*"] }]),
    ).rejects.toThrow(/at least one js or css/);
  });
});

describe("LISTENER_SOURCE removal arm (#519)", () => {
  interface FakeStyle {
    attrs: Record<string, string>;
    textContent: string;
    removed: boolean;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    remove: () => void;
  }

  function run(): { styles: FakeStyle[]; fire: (msg: Record<string, unknown>) => void } {
    const styles: FakeStyle[] = [];
    const doc = {
      head: { appendChild: (el: FakeStyle) => { styles.push(el); } },
      documentElement: { appendChild: (el: FakeStyle) => { styles.push(el); } },
      createElement: (_tag: string): FakeStyle => {
        const el: FakeStyle = {
          attrs: {},
          textContent: "",
          removed: false,
          setAttribute(k, v) { el.attrs[k] = v; },
          getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
          remove() { el.removed = true; },
        };
        return el;
      },
      querySelectorAll: (sel: string) => (sel === "style[data-zl-css]" ? styles.filter((s) => !s.removed) : []),
    };
    const handlers: Array<(ev: unknown) => void> = [];
    const ctl = {};
    const nav = {
      serviceWorker: {
        controller: ctl,
        addEventListener: (_t: string, fn: (ev: unknown) => void) => { handlers.push(fn); },
      },
    };
    const win = { __ZL: { dest: "https://target.example/page" } };
    new Function("navigator", "document", "window", LISTENER_SOURCE + ")('secret');")(nav, doc, win);
    expect(handlers).toHaveLength(1);
    return {
      styles,
      fire: (msg: Record<string, unknown>) => {
        handlers.forEach((h) => h({ source: ctl, data: msg, ports: [] }));
      },
    };
  }

  it("tags inserted styles with the per-extension record and removes exact-content matches for the owner only", () => {
    const { styles, fire } = run();
    fire({ type: "zl:scripting", extId: "a@ext", dest: "https://target.example/page", js: [], css: ["a{}", "b{}"], wantResult: false });
    fire({ type: "zl:scripting", extId: "b@ext", dest: "https://target.example/page", js: [], css: ["c{}"], wantResult: false });
    expect(styles.map((s) => s.textContent)).toEqual(["a{}", "b{}", "c{}"]);
    expect(styles[0].getAttribute("data-zl-css")).toBe("a@ext");
    expect(styles[2].getAttribute("data-zl-css")).toBe("b@ext");

    fire({ type: "zl:scripting", extId: "b@ext", dest: "https://target.example/page", js: [], css: [], removeCss: ["a{}"], wantResult: false });
    expect(styles.filter((s) => !s.removed).map((s) => s.textContent)).toEqual(["a{}", "b{}", "c{}"]);
    fire({ type: "zl:scripting", extId: "a@ext", dest: "https://target.example/page", js: [], css: [], removeCss: ["a{}"], wantResult: false });
    expect(styles.filter((s) => !s.removed).map((s) => s.textContent)).toEqual(["b{}", "c{}"]);
  });

  it("removes nothing for a removal string that was never inserted", () => {
    const { styles, fire } = run();
    fire({ type: "zl:scripting", extId: "a@ext", dest: "https://target.example/page", js: [], css: ["a{}"], wantResult: false });
    fire({ type: "zl:scripting", extId: "a@ext", dest: "https://target.example/page", js: [], css: [], removeCss: ["different{}"], wantResult: false });
    expect(styles.filter((s) => !s.removed).map((s) => s.textContent)).toEqual(["a{}"]);
  });
});
