import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZIP_LIMITS } from "../package";
import { parseManifest } from "../manifest";
import { buildBackgroundDocument, buildBackgroundSelf, bootExtension } from "../background";
import { extensions } from "../manager";
import { getExtensionContext } from "../context";
import { WebRequestRegistry } from "../webrequest";
import { makeManagedArea } from "../storage";
import { resolvePackageI18n } from "../i18n";
import { PAGE_BRIDGE_SOURCE } from "../pagebridge";
import { BRIDGE_SOURCE } from "../bridge";
import { MENUS } from "../contextmenus";
import { tabView } from "../tabs";
import type { ExtensionRecord } from "../types";

const enc = new TextEncoder();

describe("deep extensions parity", () => {
  it("raises DEFAULT_ZIP_LIMITS.maxEntries to handle large packages like LocalCDN", () => {
    expect(DEFAULT_ZIP_LIMITS.maxEntries).toBeGreaterThanOrEqual(10_000);
  });

  it("normalizes string default_icon and merges optional_host_permissions", () => {
    const { ok, parsed } = parseManifest({
      manifest_version: 3,
      name: "String Icon Ext",
      version: "1.0.0",
      action: { default_icon: "icons/icon.png", default_popup: "popup.html" },
      optional_permissions: ["bookmarks"],
      optional_host_permissions: ["https://example.com/*"],
    });
    expect(ok).toBe(true);
    expect(parsed?.action?.defaultIcon).toEqual({ default: "icons/icon.png" });
    expect(parsed?.optionalPermissions).toContain("bookmarks");
    expect(parsed?.optionalPermissions).toContain("https://example.com/*");
  });

  it("provides deleteProperty, storage shims, MutationObserver, Image, and canvas stubs on background self", async () => {
    const selfProxy = buildBackgroundSelf(
      { runtime: { id: "abc" } },
      {
        document: buildBackgroundDocument(),
        domCtors: {
          MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        },
      },
    ) as Record<string, unknown>;

    selfProxy._busy = Promise.resolve();
    expect(selfProxy._busy).toBeDefined();
    delete selfProxy._busy;
    expect(selfProxy._busy).toBeUndefined();

    const ls = selfProxy.localStorage as Storage;
    ls.setItem("k", "v");
    expect(ls.getItem("k")).toBe("v");
    ls.removeItem("k");
    expect(ls.getItem("k")).toBeNull();

    const doc = buildBackgroundDocument() as {
      createElement: (tag: string) => {
        getContext: (t: string) => {
          getImageData: (x: number, y: number, w: number, h: number) => { data: Uint8ClampedArray };
        };
      };
    };
    const canvas = doc.createElement("canvas");
    const img = canvas.getContext("2d").getImageData(0, 0, 2, 2);
    expect(img.data.length).toBe(16);
    expect(img.data.every((b) => b === 255)).toBe(true);
  });

  it("resolves ../../ classic script paths, shares lexical scope, exposes DOM globals, and fires Image.onload", async () => {
    const files = new Map<string, Uint8Array>([
      [
        "manifest.json",
        enc.encode(JSON.stringify({
          manifest_version: 2,
          name: "Deep Bg Test",
          version: "1.0.0",
          permissions: ["storage", "tabs", "idle", "bookmarks", "history", "sessions", "search", "identity", "browsingData", "contextualIdentities", "privacy", "webRequest", "webRequestBlocking", "<all_urls>"],
          background: { page: "pages/bg/background.html" },
          sidebar_action: { default_panel: "panel.html", default_title: "Panel" },
        })),
      ],
      [
        "pages/bg/background.html",
        enc.encode(
          `<script src="../../core/a.js"></script><script src="../../core/b.js"></script>`,
        ),
      ],
      [
        "core/a.js",
        enc.encode(`
          const SHARED_CONST = 41;
          self.__scriptA = document.currentScript && document.currentScript.src;
          self.__docPath = document.location && document.location.pathname;
          self.__mm = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)").matches : null;
          self.__hasMo = typeof globalThis.MutationObserver === "function";
          self.__hasImg = typeof globalThis.Image === "function";
          self.__hasDocCtor = typeof globalThis.Document === "function";
          globalThis.__busy = Promise.resolve();
          delete globalThis.__busy;
          self.__busyDeleted = globalThis.__busy === undefined;
        `),
      ],
      [
        "core/b.js",
        enc.encode(`
          self.__sharedVal = SHARED_CONST + 1;
          self.__scriptB = document.currentScript && document.currentScript.src;
          self.__imgLoaded = false;
          const im = new Image();
          im.onload = () => { self.__imgLoaded = true; };
          im.src = "icon.png";
        `),
      ],
    ]);
    const installed = await extensions.installFiles(files);
    const rec = extensions.get(installed.id)!;
    await bootExtension(rec);
    await Promise.resolve();
    await Promise.resolve();

    const live = extensions.get(rec.id)!;
    expect(live.state).toBe("running");
    expect(live.lastError).toBeNull();

    const ctx = await getExtensionContext(live);
    const b = ctx.api.browser as Record<string, any>;
    expect(b.idle).toBeDefined();
    expect(b.bookmarks).toBeDefined();
    expect(b.history).toBeDefined();
    expect(b.sessions).toBeDefined();
    expect(b.search).toBeDefined();
    expect(b.identity).toBeDefined();
    expect(b.browsingData).toBeDefined();
    expect(b.contextualIdentities).toBeDefined();
    expect(b.sidebarAction).toBeDefined();
    expect(b.privacy.services).toBeDefined();
    expect(b.webRequest.onAuthRequired).toBeDefined();
    expect(b.tabs.onReplaced).toBeDefined();
    expect(b.tabs.onAttached).toBeDefined();
    expect(b.tabs.onDetached).toBeDefined();
    expect(b.tabs.onMoved).toBeDefined();
    expect(b.tabs.onHighlighted).toBeDefined();
    expect(b.tabs.onZoomChange).toBeDefined();
    expect(b.windows.onCreated).toBeDefined();
    expect(b.windows.onRemoved).toBeDefined();
    expect(b.webNavigation.onErrorOccurred).toBeDefined();
    expect(b.webNavigation.onHistoryStateUpdated).toBeDefined();
    expect(b.webNavigation.onReferenceFragmentUpdated).toBeDefined();
    expect(b.webNavigation.onCreatedNavigationTarget).toBeDefined();

    // Per-area storage.onChanged passes (changes) only and stays area-scoped
    const localChanges: unknown[][] = [];
    const syncChanges: unknown[][] = [];
    b.storage.local.onChanged.addListener((...args: unknown[]) => localChanges.push(args));
    b.storage.sync.onChanged.addListener((...args: unknown[]) => syncChanges.push(args));
    await b.storage.local.set({ hello: "world" });
    expect(localChanges.length).toBe(1);
    expect(localChanges[0].length).toBe(1);
    expect(localChanges[0][0]).toEqual({ hello: { oldValue: undefined, newValue: "world" } });
    expect(syncChanges.length).toBe(0);

    await extensions.uninstall(rec.id);
  });

  it("exposes no-op onChanged on storage.managed", () => {
    const managed = makeManagedArea() as {
      onChanged: { addListener: (fn: unknown) => void; removeListener: (fn: unknown) => void; hasListener: (fn: unknown) => boolean };
    };
    expect(managed.onChanged).toBeDefined();
    expect(managed.onChanged.hasListener(() => {})).toBe(false);
    expect(() => managed.onChanged.addListener(() => {})).not.toThrow();
    expect(() => managed.onChanged.removeListener(() => {})).not.toThrow();
  });

  it("allows creating more than 64 context menu items per extension (SingleFile)", () => {
    const fakeRec = {
      id: "menu-limit-test",
      permissions: ["contextMenus"],
    } as ExtensionRecord;
    try {
      for (let i = 0; i < 80; i++) {
        MENUS.create(fakeRec, { id: "item-" + i, title: "Item " + i });
      }
      expect(MENUS.itemsFor(fakeRec.id).length).toBe(80);
    } finally {
      MENUS.removeAll(fakeRec.id);
    }
  });

  it("supports filter.types and redirectUrl in WebRequestRegistry.beforeRequestVerdict", () => {
    const reg = new WebRequestRegistry();
    reg.register(
      "ext-a",
      "beforeRequest",
      () => ({ redirectUrl: "extension://ext-a/resources/jquery.js" }),
      {
        perm: () => ({ hostPatterns: ["<all_urls>"], canBlock: true }),
        urls: ["https://ajax.googleapis.com/*"],
        types: ["script"],
        spec: ["blocking"],
      },
    );
    const hit = reg.beforeRequestVerdict({
      requestId: "1",
      tabId: 1,
      timeStamp: Date.now(),
      url: "https://ajax.googleapis.com/ajax/libs/jquery/3.6.0/jquery.min.js",
      method: "GET",
      type: "script",
    });
    expect(hit).toEqual({ redirectUrl: "extension://ext-a/resources/jquery.js" });

    const missType = reg.beforeRequestVerdict({
      requestId: "2",
      tabId: 1,
      timeStamp: Date.now(),
      url: "https://ajax.googleapis.com/ajax/libs/jquery/3.6.0/jquery.min.js",
      method: "GET",
      type: "image",
    });
    expect(missType).toBeNull();
  });

  it("includes cookieStoreId in tabView for Firefox container-aware extensions", () => {
    const ext = { permissions: ["tabs"], hostPermissions: ["<all_urls>"] } as ExtensionRecord;
    const view = tabView(ext, {
      id: 1,
      index: 0,
      windowId: 1,
      active: true,
      url: "https://example.com/",
      title: "Example",
    });
    expect(view.cookieStoreId).toBe("firefox-default");
  });

  it("resolves underscore locales and includes predefined i18n messages in pagebridge and content bridge stubs", async () => {
    const resolved = await resolvePackageI18n("en", async (p) => {
      if (p === "/_locales/en_US/messages.json") {
        return enc.encode(JSON.stringify({ greeting: { message: "Hi!" } }));
      }
      return null;
    });
    expect(resolved.messages.greeting?.message).toBe("Hi!");

    expect(PAGE_BRIDGE_SOURCE).toContain("@@extension_id");
    expect(PAGE_BRIDGE_SOURCE).toContain("@@ui_locale");
    expect(PAGE_BRIDGE_SOURCE).toContain("@@bidi_dir");
    expect(BRIDGE_SOURCE).toContain("onChanged");
    expect(BRIDGE_SOURCE).toContain("sync");
    expect(BRIDGE_SOURCE).toContain("i18n");
  });
});
