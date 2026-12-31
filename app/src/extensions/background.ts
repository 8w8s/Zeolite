import { extensions } from "./manager";
import { getExtensionContext, MESSENGER } from "./context";
import { idbGet, idbPut, openDb, STORE_META } from "./idb";
import { EsmModuleLoader, extractTopLevelFunctions } from "./esm";
import { normalizeExtensionPath } from "./origin";
import { EXT_ROUTE, mimeForPath } from "./serve";
import type { ExtensionId, ExtensionRecord } from "./types";

const BOOT_MARKER = "zl-boot:";
const SW_IDLE_MS = 30_000;

class BgElement {}
class BgHtmlDivElement extends BgElement {}
class BgHtmlDocument {}
class BgXmlDocument {}
class BgMutationObserver {
  observe(): void {}
  disconnect(): void {}
  takeRecords(): unknown[] {
    return [];
  }
}
class BgImage {
  width = 16;
  height = 16;
  onload: ((e: { target: BgImage }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private _src = "";
  get src(): string {
    return this._src;
  }
  set src(v: string) {
    this._src = String(v);
    queueMicrotask(() => {
      if (typeof this.onload === "function") this.onload({ target: this });
    });
  }
}

const BG_DOM_CTORS: Record<string, unknown> = {
  Element: BgElement,
  HTMLElement: BgElement,
  HTMLDivElement: BgHtmlDivElement,
  HTMLDocument: BgHtmlDocument,
  Document: BgHtmlDocument,
  XMLDocument: BgXmlDocument,
  MutationObserver: BgMutationObserver,
  Image: BgImage,
  CSS: {
    supports: () => true,
    escape: (s: unknown) => String(s).replace(/([^\w-])/g, "\\$1"),
  },
  matchMedia: (query: unknown) => ({
    matches: false,
    media: String(query ?? ""),
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }),
};

function buildBackgroundFetch(extId: ExtensionId, baseDir: string): typeof fetch {
  const normDir = baseDir.startsWith("/") ? baseDir : "/" + baseDir;
  const baseUrl = new URL(normDir, "extension://" + extId + "/");
  const routePrefix = EXT_ROUTE + extId + "/";
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let resolved: URL | null = null;
    try {
      resolved = new URL(raw, baseUrl);
    } catch {
      return globalThis.fetch(input, init);
    }
    let pkgPath: string | null = null;
    if (
      (resolved.protocol === "extension:" ||
        resolved.protocol === "moz-extension:" ||
        resolved.protocol === "chrome-extension:") &&
      resolved.host === extId
    ) {
      pkgPath = normalizeExtensionPath(resolved.pathname);
    } else if (resolved.pathname.startsWith(routePrefix)) {
      pkgPath = normalizeExtensionPath(resolved.pathname.slice(routePrefix.length - 1));
    }
    if (pkgPath !== null) {
      const bytes = await extensions.getResource(extId, pkgPath, { fromWeb: false });
      if (!bytes) {
        return new Response("Not Found", {
          status: 404,
          statusText: "Not Found",
          headers: { "content-type": "text/plain" },
        });
      }
      const copy = bytes.slice();
      return new Response(copy.buffer as ArrayBuffer, {
        status: 200,
        headers: { "content-type": mimeForPath(pkgPath) },
      });
    }
    return globalThis.fetch(input, init);
  };
}

function buildBackgroundLocation(extId: ExtensionId, pagePath: string | null): Record<string, unknown> {
  const pathname = pagePath ? (pagePath.startsWith("/") ? pagePath : "/" + pagePath) : "/";
  const origin = "extension://" + extId;
  return {
    href: origin + pathname,
    origin,
    protocol: "extension:",
    host: extId,
    hostname: extId,
    port: "",
    pathname,
    search: "",
    hash: "",
    toString() {
      return origin + pathname;
    },
  };
}

export function buildBackgroundDocument(
  loadScript?: (src: string) => Promise<void>,
): Record<string, unknown> {

  const maybeLoad = (el: Record<string, unknown>): void => {
    if (el.tagName !== "SCRIPT" || el.loaded === true) return;
    const src = String(el["attr:src"] ?? el.src ?? "");
    if (!src || !loadScript) return;
    el.loaded = true;
    void loadScript(src).then(
      () => {
        if (typeof el.onload === "function") (el.onload as () => void)();
      },
      () => {
        if (typeof el.onerror === "function") (el.onerror as () => void)();
      },
    );
  };
  const makeNode = (tag: string): Record<string, unknown> => {
    const upper = tag.toUpperCase();
    const el: Record<string, unknown> = Object.create(
      upper === "DIV" ? BgHtmlDivElement.prototype : BgElement.prototype,
    );
    Object.assign(el, {
      tagName: upper,
      style: {},
      onload: null,
      onerror: null,
      parentNode: null,
      children: [] as unknown[],
      setAttribute(k: unknown, v: unknown) {
        el["attr:" + String(k)] = String(v);
      },
      getAttribute(k: unknown) {
        const v = el["attr:" + String(k)];
        return v === undefined ? null : v;
      },
      removeAttribute(k: unknown) {
        delete el["attr:" + String(k)];
      },
      appendChild(c: unknown) {
        (el.children as unknown[]).push(c);
        if (c !== null && typeof c === "object") {
          const node = c as Record<string, unknown>;
          node.parentNode = el;
          maybeLoad(node);
        }
        return c;
      },
      removeChild(c: unknown) {
        const kids = el.children as unknown[];
        const i = kids.indexOf(c);
        if (i >= 0) kids.splice(i, 1);
        if (c !== null && typeof c === "object") {
          (c as Record<string, unknown>).parentNode = null;
        }
        return c;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
      getElementsByClassName: () => [],
    });
    if (upper === "CANVAS") {
      el.width = 0;
      el.height = 0;
      el.getContext = () => ({
        drawImage: () => undefined,
        fillRect: () => undefined,
        clearRect: () => undefined,
        getImageData: (_x: unknown, _y: unknown, w: unknown, h: unknown) => {
          const cw = Math.max(1, Number(w) || 1);
          const ch = Math.max(1, Number(h) || 1);
          return { width: cw, height: ch, data: new Uint8ClampedArray(cw * ch * 4).fill(255) };
        },
      });
    }
    return el;
  };
  const head = makeNode("head");
  const doc = Object.create(BgHtmlDocument.prototype) as Record<string, unknown>;
  Object.assign(doc, {
    readyState: "complete",
    contentType: "text/html",
    currentScript: null,
    head,
    body: makeNode("body"),
    documentElement: makeNode("html"),
    createElement: (tag: unknown) => makeNode(String(tag)),
    createTextNode: (text: unknown) => ({ data: String(text), parentNode: null }),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    getElementsByTagName: () => [],
    getElementsByClassName: () => [],
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  return doc;
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(String(key)) ? (data.get(String(key)) ?? null) : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(String(key));
    },
    setItem(key: string, value: string) {
      data.set(String(key), String(value));
    },
  };
}

export function buildBackgroundSelf(
  apiObj: Record<string, unknown>,
  opts?: {
    document?: Record<string, unknown>;
    chrome?: Record<string, unknown>;
    fetch?: typeof fetch;
    location?: Record<string, unknown>;
    domCtors?: Record<string, unknown>;
    localStorage?: Storage;
    sessionStorage?: Storage;
  },
): object {

  const workerGlobal = globalThis as Record<string, unknown>;
  const bag: Record<string, unknown> = {};
  const boundGlobal = new Map<string, unknown>();
  const noop = () => undefined;
  const localStore = opts?.localStorage ?? (workerGlobal.localStorage as Storage | undefined) ?? createMemoryStorage();
  const sessionStore = opts?.sessionStorage ?? (workerGlobal.sessionStorage as Storage | undefined) ?? createMemoryStorage();
  const self: object = new Proxy(
    {},
    {
      has: (_t, prop) => {
        if (typeof prop === "symbol") return false;
        const name = String(prop);
        if (
          name === "window" ||
          name === "self" ||
          name === "top" ||
          name === "parent" ||
          name === "browser" ||
          name === "chrome" ||
          name === "addEventListener" ||
          name === "removeEventListener" ||
          name === "localStorage" ||
          name === "sessionStorage"
        ) {
          return true;
        }
        if (name === "document") return opts?.document !== undefined;
        if (name === "fetch") return opts?.fetch !== undefined;
        if (name === "location") return opts?.location !== undefined;
        if (opts?.domCtors && Object.prototype.hasOwnProperty.call(opts.domCtors, name)) {
          return true;
        }
        if (Object.prototype.hasOwnProperty.call(bag, name)) return true;
        return Object.prototype.hasOwnProperty.call(apiObj, name);
      },
      get: (_t, prop) => {
        if (typeof prop === "symbol") return undefined;
        const name = String(prop);
        if (name === "addEventListener" || name === "removeEventListener") return noop;
        if (name === "window" || name === "self" || name === "top" || name === "parent") {
          return self;
        }
        if (name === "document") return opts?.document;
        if (name === "location") return opts?.location ?? workerGlobal.location;
        if (Object.prototype.hasOwnProperty.call(bag, name)) return bag[name];
        if (name === "localStorage") return localStore;
        if (name === "sessionStorage") return sessionStore;
        if (name === "browser") return apiObj;
        if (name === "chrome") return opts?.chrome ?? apiObj;
        if (name === "fetch") return opts?.fetch ?? workerGlobal.fetch;
        if (opts?.domCtors && Object.prototype.hasOwnProperty.call(opts.domCtors, name)) {
          return opts.domCtors[name];
        }
        const v = apiObj[name];
        if (v !== undefined) return v;
        const wv = workerGlobal[name];
        if (typeof wv === "function" && (wv as { prototype?: unknown }).prototype === undefined) {
          let b = boundGlobal.get(name);
          if (!b) {
            b = (wv as (...a: unknown[]) => unknown).bind(workerGlobal);
            boundGlobal.set(name, b);
          }
          return b;
        }
        return wv;
      },
      set: (_t, prop, value) => {
        if (typeof prop === "symbol") return true;
        const name = String(prop);
        if (
          name !== "location" && name !== "document" && name !== "window" &&
          name !== "self" && name !== "top" && name !== "parent"
        ) {
          bag[name] = value;
        }
        return true;
      },
      deleteProperty: (_t, prop) => {
        if (typeof prop === "symbol") return true;
        const name = String(prop);
        if (Object.prototype.hasOwnProperty.call(bag, name)) {
          delete bag[name];
        }
        return true;
      },
    },
  ) as unknown as object;
  return self;
}

export function backgroundIsServiceWorker(rec: ExtensionRecord): boolean {
  const bg = rec.background;
  return bg !== null && bg.scripts.length === 0 && bg.page === null && bg.serviceWorker !== null;
}

const swRunning = new Set<ExtensionId>();
const idleTimers = new Map<ExtensionId, ReturnType<typeof setTimeout>>();

const suspendEvents = new Map<ExtensionId, { _listeners: Set<() => void> }>();

export function registerSuspendEvent(id: ExtensionId, ev: { _listeners: Set<() => void> }): void {
  suspendEvents.set(id, ev);
}

function armIdleTimer(id: ExtensionId): void {
  const prev = idleTimers.get(id);
  if (prev) clearTimeout(prev);
  idleTimers.set(id, setTimeout(() => idleTerminate(id), SW_IDLE_MS));
}

export function idleTerminate(id: ExtensionId): void {
  const t = idleTimers.get(id);
  if (t) {
    clearTimeout(t);
    idleTimers.delete(id);
  }
  if (!swRunning.delete(id)) return;

  const suspend = suspendEvents.get(id);
  if (suspend) {
    for (const l of [...suspend._listeners]) {
      try {
        l();
      } catch {
      }
    }
  }
  MESSENGER.clear(id);
  const rec = extensions.get(id);
  if (rec && rec.state === "running") extensions.setState(id, "installed", null);
}

export async function wakeExtension(id: ExtensionId): Promise<void> {
  const rec = extensions.get(id);
  if (!rec || !rec.enabled || rec.state === "error") return;
  if (!backgroundIsServiceWorker(rec)) return;
  if (swRunning.has(id)) {
    armIdleTimer(id);
    return;
  }
  swRunning.add(id);
  await bootExtension(rec, { swWake: true });
  if (extensions.get(id)?.state === "error") {
    swRunning.delete(id);
    return;
  }
  armIdleTimer(id);
}

export async function bootInstalled(id: ExtensionId): Promise<void> {
  const rec = extensions.get(id);
  if (!rec || !rec.enabled || rec.state !== "installed") return;
  if (backgroundIsServiceWorker(rec)) return;
  try {
    await bootExtension(rec);
  } catch {

  }
}

export async function bootEnabled(): Promise<void> {
  for (const rec of extensions.list()) {
    if (!rec.enabled) continue;
    const bg = rec.background;
    if (!bg || (bg.scripts.length === 0 && !bg.page)) continue;

    if (backgroundIsServiceWorker(rec)) continue;
    try {
      await bootExtension(rec);
    } catch (e) {

      void e;
    }
  }
}

export async function bootExtension(
  rec: ExtensionRecord,
  opts?: { swWake?: boolean },
): Promise<void> {
  const live = extensions.get(rec.id);
  if (!live || !live.enabled) return;
  const ctx = await getExtensionContext(live);
  const db = await openDb();
  const first = (await idbGet(db, STORE_META, BOOT_MARKER + live.id)) === undefined;

  extensions.setState(live.id, "starting", null);
  try {
    type BgUnit =
      | { kind: "classic"; code: string; src?: string }
      | { kind: "module"; path: string };
    const units: BgUnit[] = [];
    const bg = live.background;
    const bgManifest = live.manifest.background as Record<string, unknown> | undefined;
    const isModuleBg = bg?.type === "module" || bgManifest?.type === "module";
    if (bg && bg.serviceWorker && bg.scripts.length === 0 && !bg.page) {
      if (isModuleBg) {
        units.push({ kind: "module", path: bg.serviceWorker });
      } else {
        const bytes = await extensions.getResource(live.id, bg.serviceWorker, { fromWeb: false });
        if (!bytes) throw new Error("background service worker missing from package: " + bg.serviceWorker);
        units.push({ kind: "classic", code: new TextDecoder().decode(bytes) });
      }
    } else if (live.background?.page) {
      const pagePath = live.background.page;
      const pageBytes = await extensions.getResource(live.id, pagePath, { fromWeb: false });
      if (!pageBytes) {
        throw new Error("background page missing from package: " + pagePath);
      }
      const page = new TextDecoder().decode(pageBytes);
      const dir = pagePath.includes("/") ? pagePath.slice(0, pagePath.lastIndexOf("/") + 1) : "";
      const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
      let m: RegExpExecArray | null;
      while ((m = scriptRe.exec(page)) !== null) {
        const attrs = m[1];
        const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const type = (typeMatch?.[1] || typeMatch?.[2] || "").toLowerCase();
        const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        if (srcMatch) {
          const raw = (srcMatch[1] || srcMatch[2] || "").split("?")[0].split("#")[0];
          if (!raw) continue;
          const base = new URL(dir.startsWith("/") ? dir : "/" + dir, "https://zl.ext/");
          const target = normalizeExtensionPath(new URL(raw, base).pathname);
          if (!target) throw new Error("background script path escapes package: " + raw);
          if (type === "module") {
            units.push({ kind: "module", path: target });
          } else {
            const bytes = await extensions.getResource(live.id, target, { fromWeb: false });
            if (!bytes) throw new Error("background script missing from package: " + raw);
            units.push({
              kind: "classic",
              code: new TextDecoder().decode(bytes),
              src: "extension://" + live.id + target,
            });
          }
          continue;
        }
        if (type && type !== "text/javascript" && type !== "application/javascript") continue;
        if (m[2].trim()) units.push({ kind: "classic", code: m[2] });
      }
    } else {
      for (const s of bg?.scripts ?? []) {
        if (isModuleBg) {
          units.push({ kind: "module", path: s });
        } else {
          const bytes = await extensions.getResource(live.id, s, { fromWeb: false });
          if (!bytes) throw new Error("background script missing from package: " + s);
          units.push({ kind: "classic", code: new TextDecoder().decode(bytes) });
        }
      }
    }

    const apiObj = ctx.api.browser as Record<string, unknown>;
    const isSwBg = backgroundIsServiceWorker(rec);
    const pageDir =
      bg?.page && bg.page.includes("/")
        ? bg.page.slice(0, bg.page.lastIndexOf("/") + 1)
        : "";
    const bgFetch = buildBackgroundFetch(live.id, pageDir);
    const bgLocation = buildBackgroundLocation(live.id, bg?.page ?? null);

    const runClassicChunk = (joined: string): void => {
      const fns = extractTopLevelFunctions(joined);
      const exportFns = fns.length
        ? "\n" +
          fns
            .map(
              (f) =>
                `if (typeof ${f} === "function" && window[${JSON.stringify(f)}] === undefined) window[${JSON.stringify(f)}] = ${f};`,
            )
            .join("\n")
        : "";
      const outer = new Function(
        "__zl_self",
        "with (__zl_self) { return function() {\n" + exportFns + "\n" + joined + "\n}; }",
      ) as (s: object) => () => void;
      outer(sandboxSelf).call(sandboxSelf);
    };

    const docStub = isSwBg
      ? undefined
      : buildBackgroundDocument(
          async (src: string): Promise<void> => {
            let path = src.split("?")[0].split("#")[0];
            const scheme = path.indexOf("://");
            if (scheme >= 0) {
              const rest = path.slice(scheme + 3);
              const slash = rest.indexOf("/");
              path = slash >= 0 ? rest.slice(slash) : "/" + rest;
            }
            if (!path.startsWith("/")) path = pageDir + path;
            const bytes = await extensions.getResource(live.id, path, {
              fromWeb: false,
            });
            if (!bytes) {
              throw new Error("background script missing from package: " + src);
            }
            const fullSrc = "extension://" + live.id + (path.startsWith("/") ? path : "/" + path);
            if (docStub) docStub.currentScript = { src: fullSrc };
            try {
              runClassicChunk(new TextDecoder().decode(bytes));
            } finally {
              if (docStub) docStub.currentScript = null;
            }
          },
        );
    const sandboxSelf = isSwBg
      ? buildBackgroundSelf(apiObj, { chrome: ctx.api.chrome, fetch: bgFetch, location: bgLocation })
      : buildBackgroundSelf(apiObj, {
          document: docStub as Record<string, unknown>,
          chrome: ctx.api.chrome,
          fetch: bgFetch,
          location: bgLocation,
          domCtors: BG_DOM_CTORS,
        });
    if (docStub) {
      docStub.location = bgLocation;
      docStub.defaultView = sandboxSelf;
    }

    const esmLoader = units.some((u) => u.kind === "module")
      ? new EsmModuleLoader({
          sandboxSelf,
          loadFile: async (p: string): Promise<string | null> => {
            const bytes = await extensions.getResource(live.id, p, { fromWeb: false });
            return bytes ? new TextDecoder().decode(bytes) : null;
          },
        })
      : null;

    if (esmLoader) {
      const modEntries = units.filter((u): u is { kind: "module"; path: string } => u.kind === "module").map((u) => u.path);
      await esmLoader.preload(modEntries);
    }

    const g = globalThis as Record<string, unknown>;
    const prevBrowser = g.browser;
    const prevChrome = g.chrome;
    const prevWindow = g.window;
    const prevDocument = g.document;
    const prevDocCtor = g.Document;
    const prevMutationObserver = g.MutationObserver;
    const prevImage = g.Image;
    g.browser = ctx.api.browser;
    g.chrome = ctx.api.chrome;
    if (!isSwBg) {
      if (g.window === undefined) g.window = sandboxSelf;
      if (g.document === undefined && docStub !== undefined) g.document = docStub;
      if (g.Document === undefined) g.Document = BG_DOM_CTORS.Document;
      if (g.MutationObserver === undefined) g.MutationObserver = BG_DOM_CTORS.MutationObserver;
      if (g.Image === undefined) g.Image = BG_DOM_CTORS.Image;
    }
    try {
      // Group consecutive classic scripts into one shared lexical/var scope
      // (so const/let/class in earlier scripts remain visible to later ones)
      // while updating document.currentScript.src before each sourced script.
      let pendingClassic: Array<{ code: string; src?: string }> = [];
      const flushClassic = () => {
        if (pendingClassic.length === 0) return;
        const hasSrc = pendingClassic.some((u) => u.src !== undefined);
        const joined = pendingClassic
          .map((u) =>
            docStub && hasSrc
              ? `document.currentScript = ${u.src ? JSON.stringify({ src: u.src }) : "null"};\n` + u.code
              : u.code,
          )
          .join("\n;\n");
        try {
          runClassicChunk(joined);
        } finally {
          if (docStub && hasSrc) docStub.currentScript = null;
        }
        pendingClassic = [];
      };
      for (const u of units) {
        if (u.kind === "classic") {
          pendingClassic.push({ code: u.code, src: u.src });
        } else {
          flushClassic();
          await esmLoader!.execute(u.path);
        }
      }
      flushClassic();
    } finally {
      if (prevBrowser === undefined) delete g.browser;
      else g.browser = prevBrowser;
      if (prevChrome === undefined) delete g.chrome;
      else g.chrome = prevChrome;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      if (prevDocument === undefined) delete g.document;
      else g.document = prevDocument;
      if (prevDocCtor === undefined) delete g.Document;
      else g.Document = prevDocCtor;
      if (prevMutationObserver === undefined) delete g.MutationObserver;
      else g.MutationObserver = prevMutationObserver;
      if (prevImage === undefined) delete g.Image;
      else g.Image = prevImage;
    }
    extensions.setState(live.id, "running", null);
  } catch (e) {
    extensions.setState(live.id, "error", "background: " + String(e));
    console.warn("[zl-ext] background failed", live.id, String(e));
    return;
  }

  const rt = ctx.api.browser.runtime as unknown as {
    onInstalled: { _listeners: Set<(d: unknown) => void> };
    onStartup: { _listeners: Set<() => void> };
  };
  try {
    if (first) {
      for (const l of rt.onInstalled._listeners) l({ reason: "install" });
    } else if (!opts?.swWake) {
      for (const l of rt.onStartup._listeners) l();
    }
  } catch {
  }
  await idbPut(db, STORE_META, BOOT_MARKER + live.id, Date.now());
}
