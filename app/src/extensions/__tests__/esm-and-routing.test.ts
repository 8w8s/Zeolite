import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { EsmModuleLoader, extractTopLevelFunctions, transformEsm } from "../esm";
import { extensions } from "../manager";
import { bootExtension } from "../background";
import { MESSENGER, getExtensionContext } from "../context";
import { EXT_ROUTE, extPageOpenUrl, serveExtensionAsset } from "../serve";
import { PAGE_BRIDGE_SOURCE } from "../pagebridge";
import { shouldRecaptureStrayTopLevel } from "../../stray-toplevel";

const enc = new TextEncoder();

describe("ESM transformer and loader", () => {
  it("handles live bindings, circular imports, top-level await, dynamic import, and template regexes", async () => {
    const files: Record<string, string> = {
      "/entry.js": `
        import defVal, { count, inc } from './counter.js';
        import * as ns from './counter.js';
        import { fromB } from './a.js';
        import { browser } from './shadow.js';
        const dyn = await import('./dyn.js');
        const re = \`'\${"a'b".replace(/'/g, "\\\\'")}'\`;
        inc();
        self.result = { defVal, count, nsCount: ns.count, fromB: fromB(), shadowed: browser, dynVal: dyn.answer, re };
      `,
      "/counter.js": `
        export let count = 1;
        export function inc() { count += 1; }
        export default "hello";
      `,
      "/a.js": `
        import { bVal } from './b.js';
        export function aVal() { return 40; }
        export function fromB() { return bVal(); }
      `,
      "/b.js": `
        import { aVal } from './a.js';
        export function bVal() { return aVal() + 2; }
      `,
      "/shadow.js": `export const browser = "shadowed-ok";`,
      "/dyn.js": `export const answer = 99;`,
    };
    const sandboxSelf: Record<string, unknown> = { browser: "real-browser", self: null as unknown };
    sandboxSelf.self = sandboxSelf;

    const loader = new EsmModuleLoader({
      sandboxSelf,
      loadFile: async (p) => files[p] ?? null,
    });
    await loader.run(["/entry.js"]);
    expect(sandboxSelf.result).toEqual({
      defVal: "hello",
      count: 2,
      nsCount: 2,
      fromB: 42,
      shadowed: "shadowed-ok",
      dynVal: 99,
      re: "'a\\'b'",
    });
  });

  it("extracts top-level classic function names without matching nested ones", () => {
    const names = extractTopLevelFunctions(`
      function getData(k) { function inner() {} return k; }
      async function saveOnDisk() {}
      const x = "function fake() {}";
    `);
    expect(names).toEqual(["getData", "saveOnDisk"]);
  });

  it("deduplicates repeated imports of the same specifier", () => {
    const t = transformEsm(`import a from './x.js';\nimport { b } from './x.js';\nconsole.log(a, b);`, "/main.js");
    expect(t.deps).toEqual(["/x.js"]);
    expect(t.code.match(/const __m0 =/g)).toHaveLength(1);
  });
});

describe("background runtime parity (classic globals, package fetch, ESM, DOM stubs)", () => {
  it("exposes top-level classic functions on window and serves relative package fetch", async () => {
    await extensions.startup();
    const manifest = {
      manifest_version: 2,
      name: "BgParityClassic",
      version: "1.0",
      permissions: ["storage"],
      background: { page: "bg/index.html" },
    };
    const { id } = await extensions.installFiles(
      new Map<string, Uint8Array>([
        ["manifest.json", enc.encode(JSON.stringify(manifest))],
        ["bg/index.html", enc.encode('<script src="classic.js"></script><script src="mod.js" type="module"></script>')],
        ["bg/classic.js", enc.encode(`
          self.scriptSrc = document.currentScript.src;
          self.isDoc = document instanceof HTMLDocument && !(self.browser instanceof Element);
          self.hasCss = CSS.supports("selector(a:has(b))");
          function pingFn(x) { return "ok:" + x; }
        `)],
        ["bg/mod.js", enc.encode(`
          const text = await fetch("../config/data.txt").then(r => r.text());
          browser.runtime.onMessage.addListener((req) => {
            if (req.fn && typeof window[req.fn] === "function") {
              return Promise.resolve({
                val: window[req.fn](req.arg),
                text,
                scriptSrc: self.scriptSrc,
                isDoc: self.isDoc,
                hasCss: self.hasCss,
              });
            }
          });
        `)],
        ["config/data.txt", enc.encode("dark-config-ok")],
      ]),
    );
    await bootExtension(extensions.get(id)!);
    expect(extensions.get(id)?.lastError).toBeNull();
    expect(extensions.get(id)?.state).toBe("running");

    const reply = await MESSENGER.sendMessage(
      id,
      { extensionId: id, id, context: "extension-page", url: "extension://" + id + "/options.html", origin: "extension://" + id },
      { fn: "pingFn", arg: 7 },
    );
    expect(reply).toEqual({
      val: "ok:7",
      text: "dark-config-ok",
      scriptSrc: "extension://" + id + "/bg/classic.js",
      isDoc: true,
      hasCss: true,
    });
  });

  it("boots MV3 module background scripts and supports storage.getKeys + getBytesInUse(null) + DNR getEnabledRulesets string[]", async () => {
    await extensions.startup();
    const manifest = {
      manifest_version: 3,
      name: "BgParityModule",
      version: "1.0",
      permissions: ["storage", "declarativeNetRequest"],
      background: { scripts: ["/js/bg.js"], type: "module" },
      declarative_net_request: {
        rule_resources: [{ id: "default", enabled: true, path: "rules.json" }],
      },
    };
    const { id } = await extensions.installFiles(
      new Map<string, Uint8Array>([
        ["manifest.json", enc.encode(JSON.stringify(manifest))],
        ["rules.json", enc.encode("[]")],
        ["js/helper.js", enc.encode("export const tag = 'esm-mv3';")],
        ["js/bg.js", enc.encode(`
          import { tag } from './helper.js';
          await browser.storage.local.set({ k1: "v1", k2: "v2" });
          const keys = await browser.storage.local.getKeys();
          const bytes = await browser.storage.local.getBytesInUse(null);
          const rulesets = await browser.declarativeNetRequest.getEnabledRulesets();
          browser.runtime.onMessage.addListener(() => Promise.resolve({ tag, keys, bytes, rulesets }));
        `)],
      ]),
    );
    await bootExtension(extensions.get(id)!);
    expect(extensions.get(id)?.lastError).toBeNull();
    expect(extensions.get(id)?.state).toBe("running");

    const reply = await MESSENGER.sendMessage(
      id,
      { extensionId: id, id, context: "background", url: null },
      { ping: 1 },
    ) as { tag: string; keys: string[]; bytes: number; rulesets: string[] };
    expect(reply.tag).toBe("esm-mv3");
    expect(reply.keys.sort()).toEqual(["k1", "k2"]);
    expect(reply.bytes).toBeGreaterThan(0);
    expect(Array.isArray(reply.rulesets)).toBe(true);
  });

  it("does not let a listener returning false cancel another async listener, and preserves port.sender", async () => {
    await extensions.startup();
    const manifest = {
      manifest_version: 2,
      name: "MsgAndPortParity",
      version: "1.0",
      permissions: [],
    };
    const { id } = await extensions.installFiles(
      new Map([["manifest.json", enc.encode(JSON.stringify(manifest))]]),
    );
    const off1 = MESSENGER.onMessage(id, (_m, _s, send) => {
      setTimeout(() => send("from-async"), 5);
      return true;
    });
    const off2 = MESSENGER.onMessage(id, () => false);
    const reply = await MESSENGER.sendMessage(id, { extensionId: id, id, context: "extension-page", url: null }, {});
    off1();
    off2();
    expect(reply).toBe("from-async");

    let seenSender: unknown = null;
    const offC = MESSENGER.onConnect(id, (port) => {
      seenSender = port.sender;
    });
    MESSENGER.connect(id, "p", {
      extensionId: id,
      id,
      context: "extension-page",
      url: "extension://" + id + "/dashboard.html",
      origin: "extension://" + id,
    });
    offC();
    expect(seenSender).toMatchObject({
      id,
      url: "extension://" + id + "/dashboard.html",
      origin: "extension://" + id,
    });
  });

  it("places query token before hash in extPageOpenUrl, skips stray recapture, and respects liveNs/toJSON/bind in pagebridge", async () => {
    await extensions.startup();
    const manifest = {
      manifest_version: 2,
      name: "HashOptionsExt",
      version: "1.0",
      permissions: ["storage"],
      options_ui: { page: "options/index.html#settings" },
    };
    const { id } = await extensions.installFiles(
      new Map<string, Uint8Array>([
        ["manifest.json", enc.encode(JSON.stringify(manifest))],
        ["options/index.html", enc.encode("<html><head></head><body>hi</body></html>")],
      ]),
    );
    const rec = extensions.get(id)!;
    const url = extPageOpenUrl(rec, "options")!;
    expect(url).toMatch(/^\/options\/index\.html\?zlExt=[a-f0-9]{32}&zlPageTok=[^#]+#settings$/);

    const g = globalThis as Record<string, unknown>;
    const prevSelf = g.self;
    g.self = {
      location: { origin: "https://sw.example" },
      registration: { scope: "https://sw.example/" },
    };
    try {
      const ev = {
        request: {
          url: "https://sw.example" + url,
          method: "GET",
          mode: "navigate",
          destination: "document",
        },
        clientId: "",
      } as unknown as FetchEvent;
      expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
    } finally {
      if (prevSelf === undefined) delete g.self;
      else g.self = prevSelf;
    }

    // Subdirectory <base href>
    const served = await serveExtensionAsset(
      new Request("https://sw.example" + EXT_ROUTE + id + "/options/index.html?zlPageTok=" + new URL("https://sw.example" + url).searchParams.get("zlPageTok")),
      new URL("https://sw.example" + EXT_ROUTE + id + "/options/index.html?zlPageTok=" + new URL("https://sw.example" + url).searchParams.get("zlPageTok")),
      { nav: true, resultingClientId: "c-hash-1" },
    );
    expect(await served.text()).toContain('<base href="/zl-ext/' + id + '/options/">');

    // pagebridge liveNs + toJSON + Function.prototype.bind + chrome.extension callback
    const page: Record<string, unknown> = {};
    const installBridge = new Function(
      "ZL_PAGE_CFG", "window", "navigator", "MessageChannel", PAGE_BRIDGE_SOURCE,
    ) as (c: unknown, w: unknown, n: unknown, ch: typeof MessageChannel) => void;
    installBridge(
      { ext: id, base: EXT_ROUTE + id, calls: [], ns: [], liveNs: ["runtime", "storage"] },
      page,
      { serviceWorker: { controller: { postMessage() {} } } },
      MessageChannel,
    );
    const chrome = page.chrome as Record<string, unknown>;
    expect(chrome.fontSettings).toBeUndefined();
    expect(chrome.storage).toBeTruthy();
    expect((chrome.storage as Record<string, unknown>).toJSON).toBeUndefined();
    const getKeys = ((chrome.storage as Record<string, unknown>).local as Record<string, unknown>).getKeys as Function;
    expect(typeof getKeys.bind).toBe("function");
    expect(getKeys.bind).toBe(Function.prototype.bind);

    // chrome.extension.isAllowedFileSchemeAccess callback works
    const ctx = await getExtensionContext(rec);
    const chExt = (ctx.api.chrome as { extension: { isAllowedFileSchemeAccess: (cb: (v: boolean) => void) => void } }).extension;
    const allowed = await new Promise<boolean>((resolve) => chExt.isAllowedFileSchemeAccess(resolve));
    expect(allowed).toBe(false);
  });
});
