import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navLoopResetForTests } from "../navloop";
import { challengeLoopResetForTests } from "../challengeloop";

beforeEach(() => {
  navLoopResetForTests();
  challengeLoopResetForTests();
});

const transportMock = vi.hoisted(() => ({
  calls: 0,
  urls: [] as string[],
  queue: [] as Response[],
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string) => {
      transportMock.calls++;
      transportMock.urls.push(url);
      const queued = transportMock.queue.shift();
      if (queued instanceof Error) throw queued;
      if (queued) return queued;
      return new Response("mock", { headers: { "content-type": "text/plain" } });
    },
  },
}));

vi.mock("../rewriter_wasm/rewriter_wasm.js", () => {
  class JsRewriter {
    process(s: string) { return s; }
    finish() { return ""; }
    add_injection(_p: string) {}
    set_blocked_hosts(_h: string[]) {}
    set_lazy_images() {}
  }
  class JsCssRewriter {
    process(s: string) { return s; }
    finish() { return ""; }
  }
  return {
    JsRewriter,
    JsCssRewriter,
    rewriteCss: (css: string) => css,
    rewriteJsBody: (js: string) => js,
    globalsStats: () => "0,0,0",
    default: async () => {},
  };
});

import { handleFetch } from "../request";
import { forwardedHeaders } from "../request";
import { encodeDestLegacy } from "../codec";
import { challengeZoneLabelScript, decideTransport, extractCspNonce, planResponseTransit, relabelChallengeZone, spliceChallengeFingerprint, spliceChallengeWs, spliceChallengeFirewall, CHALLENGE_FIREWALL_SCRIPT, CHALLENGE_ZONE_PATCH_CAP } from "../transit";
import { initTransform, type TransformDeps } from "../transform";
import { setFingerprint, VCTX } from "../swstate";
import { DEFAULT_PROFILE, fingerprintScript, workerFingerprintScript } from "../fingerprint";

const ORIGIN = "https://w.example.org";

const siteScript = vi.fn(async (_base: string) => null);
function transformDeps(): TransformDeps {
  return {
    routeReady: () => Promise.resolve(),
    routeKey: () => "a2V5",
    fpScript: () => null,
    siteScript,
    setDegraded: vi.fn((_reason: string) => {}),
    lazyImages: () => false,
  };
}

describe("D1: cf-mitigated challenge documents decide verbatim (planner)", () => {
  const site = "https://site.example/";

  it("demotes a rewrite-fallback document to NativeTransit CF_CHALLENGE_VERBATIM when the response carries the edge-signed pair (cf-mitigated: challenge + cf-ray)", () => {
    const plan = planResponseTransit(
      decideTransport(site, "document"),
      "text/html; charset=utf-8",
      "document",
      site,
      null,
      { get: (n: string) => (n.toLowerCase() === "cf-mitigated" ? "challenge" : n.toLowerCase() === "cf-ray" ? "8f44f9c24f07-Tokyo" : null) },
    );
    expect(plan.decision).toEqual({ mode: "NativeTransit", reason: "CF_CHALLENGE_VERBATIM" });
    expect(plan.strategy).toBe("native");
    expect(plan.evidence).toBe("challenge-namespace");
  });

  it("a header-only spoof (cf-mitigated: challenge without the cf-ray edge stamp) stays on the rewrite path", () => {
    const plan = planResponseTransit(
      decideTransport(site, "document"),
      "text/html; charset=utf-8",
      "document",
      site,
      null,
      { get: (n: string) => (n.toLowerCase() === "cf-mitigated" ? "challenge" : null) },
    );
    expect(plan.decision).toEqual({ mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" });
  });

  it("leaves the document rewrite-required when no response headers are given (old call shape) or the flag is absent", () => {
    const noHeaders = planResponseTransit(decideTransport(site, "document"), "text/html", "document", site);
    expect(noHeaders.decision).toEqual({ mode: "RewriteFallback", reason: "DOCUMENT_REWRITE_REQUIRED" });
    const otherFlag = planResponseTransit(decideTransport(site, "document"), "text/html", "document", site, null, { get: () => "blocked" });
    expect(otherFlag.decision.mode).toBe("RewriteFallback");
  });

  it("never turns a Blocked decision transportable, even challenge-flagged", () => {
    const plan = planResponseTransit(
      { mode: "Blocked", reason: "BLOCKED_RULES" },
      "text/html",
      "document",
      site,
      null,
      { get: () => "challenge" },
    );
    expect(plan.decision.mode).toBe("Blocked");
  });

  it("still exempts /cdn-cgi/ paths without needing the header", () => {
    const cgi = "https://site.example/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=x";
    const plan = planResponseTransit(decideTransport(cgi, "script"), "application/javascript", "script", cgi);
    expect(plan.decision).toEqual({ mode: "NativeTransit", reason: "CDN_CGI_NATIVE" });
  });
});

describe("D1/D2: handleFetch serving (integration)", () => {
  const mkEvent = (
    url: string,
    mode: string,
    destination: string,
    referrer: string,
    clientId: string,
    resultingClientId?: string,
  ) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url,
        method: "GET",
        mode,
        destination,
        credentials: "same-origin",
        referrer,
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: resultingClientId ?? clientId,
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  let clientsMap: Record<string, { type: string; url: string; frameType?: string }>;
  let fetchStub: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.urls = [];
    transportMock.queue = [];
    VCTX.clear();
    clientsMap = {};
    siteScript.mockClear();
    initTransform(transformDeps());
    fetchStub = vi.fn(async () => new Response("shell-asset", { status: 200, headers: { "content-type": "application/javascript" } }));
    vi.stubGlobal("fetch", fetchStub);
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
      registration: { scope: ORIGIN + "/" },
      clients: {
        get: async (id: string) => clientsMap[id] ?? null,
      },
    });
    vi.stubGlobal("caches", {
      open: async () => {
        throw new Error("no cache storage");
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    VCTX.clear();
  });

  const CHALLENGE_HTML =
    '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script nonce="abc">window._cf_chl_opt={cH:"x"};</script></body></html>';

  it("serves an edge-signed cf-mitigated challenge document verbatim except the storage-firewall prelude (no bootstrap splice)", async () => {
    transportMock.queue.push(
      new Response(CHALLENGE_HTML, {
        status: 403,
        headers: { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", "cf-ray": "8f44f9c24f07-Tokyo" },
      }),
    );
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "navigate", "document", "", "doc-1");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(403);
    const body = await served.text();

    expect(body).toBe(spliceChallengeFirewall(CHALLENGE_HTML, "site.example"));
    expect(body).toContain(CHALLENGE_FIREWALL_SCRIPT);
    expect(body).toContain(challengeZoneLabelScript("site.example"));
    expect(body).not.toContain("__ZL");
  });

  it("a header-only spoofed flag falls back to the rewrite pipe (bootstrap isolation re-attached), never the verbatim serve", async () => {
    const SPOOF = '<!DOCTYPE html><html><head><title>totally a challenge</title></head><body>hi</body></html>';
    transportMock.queue.push(
      new Response(SPOOF, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge" },
      }),
    );
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://attacker.example/"), "navigate", "document", "", "doc-9");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    const body = await served.text();
    expect(body).toContain("__ZL");
    expect(body).not.toBe(SPOOF);
  });

  it("control: an ordinary 200 HTML document is still rewritten (bootstrap spliced)", async () => {
    const DOC = "<!DOCTYPE html><html><head><title>t</title></head><body>hi</body></html>";
    transportMock.queue.push(new Response(DOC, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "navigate", "document", "", "doc-2");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(200);
    const body = await served.text();
    expect(body).toContain("__ZL");
    expect(body).not.toBe(DOC);
  });

  it("D2: resolves a context-less child realm's root-relative /cdn-cgi/ script against the open proxied page", async () => {

    transportMock.queue.push(new Response("<!DOCTYPE html><html><head></head><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
    const nav = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "navigate", "document", "", "doc-1", "doc-1");
    handleFetch(nav.ev);
    await nav.armed[0]!;
    expect(VCTX.has("doc-1")).toBe(true);

    clientsMap["blob-1"] = { type: "window", url: "blob:" + ORIGIN + "/9f2c-uuid", frameType: "nested" };
    transportMock.queue.push(new Response("window._cf_chl_opt={};", { status: 200, headers: { "content-type": "application/javascript" } }));
    const scriptUrl = ORIGIN + "/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=r1";
    const sub = mkEvent(scriptUrl, "no-cors", "script", "", "blob-1");
    handleFetch(sub.ev);
    expect(sub.armed.length).toBe(1);
    const served = await sub.armed[0]!;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("window._cf_chl_opt={};");

    expect(transportMock.urls.some((u) => u === "https://site.example/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=r1")).toBe(true);
  });

  it("D2 guard: the host shell (top-level, non-engine path) keeps the passthrough for its own assets", async () => {
    transportMock.queue.push(new Response("<!DOCTYPE html><html><head></head><body>ok</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
    const nav = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "navigate", "document", "", "doc-1", "doc-1");
    handleFetch(nav.ev);
    await nav.armed[0]!;

    clientsMap["shell-1"] = { type: "window", url: ORIGIN + "/?url=https%3A%2F%2Fsite.example%2F", frameType: "top-level" };
    const sub = mkEvent(ORIGIN + "/main.js", "no-cors", "script", ORIGIN + "/?url=https%3A%2F%2Fsite.example%2F", "shell-1");
    handleFetch(sub.ev);
    const served = await sub.armed[0]!;

    expect(await served.text()).toBe("shell-asset");
    expect(transportMock.urls.some((u) => u.includes("site.example/main.js"))).toBe(false);
  });

  it("D2 fail-closed: with no proxied window open, a context-less request still passes through", async () => {
    clientsMap["blob-9"] = { type: "window", url: "blob:" + ORIGIN + "/uuid", frameType: "nested" };
    const sub = mkEvent(ORIGIN + "/cdn-cgi/x.js", "no-cors", "script", "", "blob-9");
    handleFetch(sub.ev);
    const served = await sub.armed[0]!;
    expect(await served.text()).toBe("shell-asset");
    expect(transportMock.urls.some((u) => u.includes("/cdn-cgi/"))).toBe(false);
  });
});

describe("D3: relabelChallengeZone (unit)", () => {
  it("relabels a single-quoted inline cZone and leaves every other byte alone", () => {
    const html = '<script nonce="n">window._cf_chl_opt={cH:"x",cZone: \'rumble.com\',cRay:"r1"};</script>';
    const out = relabelChallengeZone(html);
    expect(out).toBe('<script nonce="n">window._cf_chl_opt={cH:"x",cZone: location.hostname,cRay:"r1"};</script>');
  });

  it("relabels a double-quoted cZone", () => {
    expect(relabelChallengeZone('cZone: "dash.cloudflare.com"')).toBe("cZone: location.hostname");
  });

  it("is a no-op when no cZone literal is present", () => {
    const html = "<html><body>no opt here</body></html>";
    expect(relabelChallengeZone(html)).toBe(html);
  });

  it("never touches cZone-like substrings inside longer identifiers", () => {
    const html = "var mycZone: 'x'; cZone: 'a.example';";
    expect(relabelChallengeZone(html)).toBe("var mycZone: 'x'; cZone: location.hostname;");
  });

  it("exposes a sane patch cap", () => {
    expect(CHALLENGE_ZONE_PATCH_CAP).toBeGreaterThan(64 * 1024);
  });
});

describe("D3: handleFetch relabels the cZone literal in cf-mitigated docs only", () => {
  const mkEvent = (
    url: string,
    mode: string,
    destination: string,
    referrer: string,
    clientId: string,
    resultingClientId?: string,
  ) => {
    const armed: Promise<Response>[] = [];
    const ev = {
      request: {
        url,
        method: "GET",
        mode,
        destination,
        credentials: "same-origin",
        referrer,
        body: null,
        headers: new Headers(),
      },
      clientId,
      resultingClientId: resultingClientId ?? clientId,
      respondWith: (p: Promise<Response>) => void armed.push(p),
      waitUntil: () => {},
    } as unknown as FetchEvent;
    return { ev, armed };
  };

  let clientsMap: Record<string, { type: string; url: string; frameType?: string }>;

  beforeEach(() => {
    transportMock.calls = 0;
    transportMock.urls = [];
    transportMock.queue = [];
    VCTX.clear();
    clientsMap = {};
    siteScript.mockClear();
    initTransform(transformDeps());
    vi.stubGlobal("fetch", vi.fn(async () => new Response("shell-asset", { status: 200 })));
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async (id: string) => clientsMap[id] ?? null },
    });
    vi.stubGlobal("caches", { open: async () => { throw new Error("no cache storage"); } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    VCTX.clear();
  });

  const CHALLENGE_HTML_ZONE =
    '<!DOCTYPE html><html><head><title>Just a moment...</title><script nonce="abc">window._cf_chl_opt={cH:"x",cZone: \'site.example\',cRay:"r1",cType:\'managed\'};</script></head><body>challenge</body></html>';

  it("serves a cf-mitigated challenge doc with the cZone literal relabeled, status and all other bytes intact", async () => {
    transportMock.queue.push(
      new Response(CHALLENGE_HTML_ZONE, {
        status: 403,
        headers: { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", "cf-ray": "8f44f9c24f07-Tokyo", "content-length": String(CHALLENGE_HTML_ZONE.length) },
      }),
    );
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "navigate", "document", "", "doc-z1");
    handleFetch(ev);
    expect(armed.length).toBe(1);
    const served = await armed[0]!;
    expect(served.status).toBe(403);
    const body = await served.text();
    expect(body).toContain("cZone: location.hostname");
    expect(body).not.toContain("cZone: 'site.example'");

    expect(body).toBe(spliceChallengeFirewall(CHALLENGE_HTML_ZONE.replace("cZone: 'site.example'", "cZone: location.hostname"), "site.example"));
    expect(body).not.toContain("__ZL");

    expect(served.headers.get("content-length")).toBeNull();
  });

  it("serves a cf-mitigated doc without a cZone literal with only the firewall splice", async () => {
    const NOZONE = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script nonce="abc">window._cf_chl_opt={cH:"x"};</script></body></html>';
    transportMock.queue.push(
      new Response(NOZONE, { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", "cf-ray": "8f44f9c24f07-Tokyo" } }),
    );
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "navigate", "document", "", "doc-z2");
    handleFetch(ev);
    const served = await armed[0]!;
    expect(served.status).toBe(403);
    expect(await served.text()).toBe(spliceChallengeFirewall(NOZONE, "site.example"));
  });

  it("does not relabel ordinary (non-challenge-flagged) HTML documents", async () => {
    const DOC = '<!DOCTYPE html><html><head><title>t</title></head><body><script>var cZone: \'site.example\';</script></body></html>';
    transportMock.queue.push(new Response(DOC, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    const { ev, armed } = mkEvent(ORIGIN + encodeDestLegacy("https://site.example/"), "navigate", "document", "", "doc-z3");
    handleFetch(ev);
    const served = await armed[0]!;
    const body = await served.text();

    expect(body).not.toContain("cZone: location.hostname");
  });
});

describe("the challenge storage firewall denies engine-own names in the doc realm", () => {
  const run = (w: unknown) => void new Function("window", CHALLENGE_FIREWALL_SCRIPT)(w);

  it("indexedDB: zl-* opens throw, legit names pass through, databases() hides engine-own DBs", async () => {
    const passed: string[] = [];
    const fakeReq = { tag: "req" };
    const w = {
      indexedDB: {
        open: (n: string) => { passed.push(n); return fakeReq; },
        deleteDatabase: (n: string) => { passed.push("del:" + n); return fakeReq; },
        databases: async () => [{ name: "zl-extensions" }, { name: "zl-route" }, { name: "site-notes" }],
        cmp: <T>(a: T, b: T) => (a === b ? 0 : 1),
      },
    };
    run(w);
    const idb = (w as { indexedDB: { open(n: string): unknown; deleteDatabase(n: string): unknown; databases(): Promise<{ name: string }[]>; cmp<T>(a: T, b: T): number } }).indexedDB;
    expect(() => idb.open("zl-extensions")).toThrow("blocked");
    expect(() => idb.open("zl-route")).toThrow("blocked");
    expect(() => idb.deleteDatabase("zl-extensions")).toThrow("blocked");
    expect(passed).toEqual([]);
    expect(idb.open("site-notes")).toBe(fakeReq);
    expect(passed).toEqual(["site-notes"]);
    expect(idb.cmp(fakeReq, fakeReq)).toBe(0);
    const dbs = await idb.databases();
    expect(dbs.map((d) => d.name)).toEqual(["site-notes"]);
  });

  it("caches: zeolite-* open rejects, keys() hides engine-own, has/delete answer false for engine-own, match is fail-closed on a named engine cache", async () => {
    const opened: string[] = [];
    const fakeCache = { tag: "cache" };
    const w = {
      caches: {
        open: async (n: string) => { opened.push(n); return fakeCache; },
        has: async () => true,
        delete: async () => true,
        keys: async () => ["zeolite-engine-v1", "zeolite-jar-profile-v1", "zeolite-pages-v2", "zeolite-pages-index-v1", "zeolite-route-v1", "site-cache"],
        match: async () => "hit" as unknown,
      },
    };
    run(w);
    const c = (w as { caches: { open(n: string): Promise<unknown>; has(n: string): Promise<boolean>; delete(n: string): Promise<boolean>; keys(): Promise<string[]>; match(r: unknown, o?: { cacheName?: string }): Promise<unknown> } }).caches;
    await expect(c.open("zeolite-jar-profile-v1")).rejects.toThrow("blocked");
    await expect(c.open("zeolite-pages-v2")).rejects.toThrow("blocked");
    expect(opened).toEqual([]);
    expect(await c.open("site-cache")).toBe(fakeCache);
    expect(await c.has("zeolite-route-v1")).toBe(false);
    expect(await c.delete("zeolite-pages-index-v1")).toBe(false);
    expect(await c.keys()).toEqual(["site-cache"]);
    expect(await c.match("https://x/", { cacheName: "zeolite-engine-v1" })).toBeUndefined();
    expect(await c.match("https://x/")).toBe("hit");
  });
});

describe("spliceChallengeFirewall tag matching", () => {
  const TAG = "<script>" + CHALLENGE_FIREWALL_SCRIPT + "</script>";

  it("splices after the head open tag, then html, then doctype, else the front", () => {
    expect(spliceChallengeFirewall('<html><head lang="en"><title>x</title></head>'))
      .toBe('<html><head lang="en">' + TAG + "<title>x</title></head>");
    expect(spliceChallengeFirewall("<HTML><body>x</body>")).toBe("<HTML>" + TAG + "<body>x</body>");
    expect(spliceChallengeFirewall("<!doctype html>x")).toBe("<!doctype html>" + TAG + "x");
    expect(spliceChallengeFirewall("plain")).toBe(TAG + "plain");
  });

  it("does not mistake <header> for <head> or <htmlx> for <html>", () => {
    expect(spliceChallengeFirewall("<html><header>h</header><head>")).toBe(
      "<html><header>h</header><head>" + TAG,
    );
    expect(spliceChallengeFirewall("<htmlx><b>")).toBe(TAG + "<htmlx><b>");
  });

  it("a hostile body of unclosed <head tags is linear, not quadratic", () => {
    const hostile = "<head ".repeat(170_000);
    const t = performance.now();
    expect(spliceChallengeFirewall(hostile)).toBe(TAG + hostile);
    // 11 s per 400 KB pass before the fix
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe("D4: challenge zone label", () => {
  const LABEL = challengeZoneLabelScript("site.example");

  it("embeds the challenged host and matches only the exact trimmed hostname text", () => {
    expect(LABEL).toContain('"site.example"');
    expect(LABEL).toContain("t===location.hostname");
    expect(LABEL).toContain("MutationObserver");
  });

  it("splice ordering: the firewall stays first, the label rides behind it, and no host means no label", () => {
    const doc = '<html><head></head><body>x</body></html>';
    const both = spliceChallengeFirewall(doc, "site.example");
    expect(both.indexOf(CHALLENGE_FIREWALL_SCRIPT)).toBeGreaterThanOrEqual(0);
    expect(both.indexOf(CHALLENGE_FIREWALL_SCRIPT)).toBeLessThan(both.indexOf(LABEL));
    expect(spliceChallengeFirewall(doc)).not.toContain(LABEL);
  });
});


describe("CDN_CGI_NATIVE challenge HTML fingerprint splicing", () => {
  it("extracts CSP nonce from header, entity-encoded meta CSP, or script tag", () => {
    expect(extractCspNonce("<html></html>", "script-src 'nonce-hdr123'")).toBe("hdr123");
    const metaHtml = "<!DOCTYPE HTML><html><head><meta http-equiv=\"content-security-policy\" content=\"default-src &#39;none&#39;; script-src &#39;nonce-Meta_456+=/&#39;\"></head></html>";
    expect(extractCspNonce(metaHtml)).toBe("Meta_456+=/");
    expect(extractCspNonce("<script nonce=\"sc789\">x</script>")).toBe("sc789");
    expect(extractCspNonce("<html><head></head></html>")).toBeNull();
  });

  it("splices nonce-matched fingerprint and blob-worker wrapper into head", () => {
    const html = "<!DOCTYPE HTML><html><head><meta http-equiv=\"content-security-policy\" content=\"script-src &#39;nonce-TokABC123&#39;\"></head><body>ok</body></html>";
    const docFp = fingerprintScript(DEFAULT_PROFILE);
    const wrkFp = workerFingerprintScript(DEFAULT_PROFILE);
    const out = spliceChallengeFingerprint(html, docFp, wrkFp);
    expect(out.startsWith("<!DOCTYPE HTML><html><head><script nonce=\"TokABC123\">")).toBe(true);
    expect(out).toContain(DEFAULT_PROFILE.userAgent);
    expect(out).toContain("createObjectURL");
    expect(out).toContain("Worker");
    expect(out).toContain('typeof u === "string" || hasDefault');
    expect(out.endsWith("<body>ok</body></html>")).toBe(true);
  });

  it("splices nonce-matched WebSocket bridge into CDN_CGI_NATIVE HTML in native mode, and adds fingerprint when active", async () => {
    initTransform(transformDeps());
    const target = "https://site.example/cdn-cgi/challenge-platform/h/g/turnstile/flexible?lang=auto";
    const reqUrl = ORIGIN + encodeDestLegacy(target);
    const raw = "<!DOCTYPE HTML><html><head><meta http-equiv=\"content-security-policy\" content=\"script-src &#39;nonce-N99&#39;\"></head><body>widget</body></html>";

    const prevSelf = (globalThis as Record<string, unknown>).self;
    (globalThis as Record<string, unknown>).self = { location: new URL(ORIGIN + "/") };
    const runFetch = async (req: Request, resultingClientId: string): Promise<Response> => {
      let captured!: Promise<Response>;
      handleFetch({
        request: req,
        clientId: "c1",
        resultingClientId,
        waitUntil: () => {},
        respondWith: (p: Promise<Response>) => { captured = p; },
      } as unknown as FetchEvent);
      return await captured;
    };

    setFingerprint(null);
    const req0 = new Request(reqUrl, { method: "GET" });
    Object.defineProperty(req0, "destination", { value: "iframe" });
    transportMock.queue.push(new Response(raw, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    const resNative = await runFetch(req0, "c2");
    expect(resNative.status).toBe(200);
    const nativeBody = await resNative.text();
    expect(resNative.headers.get("x-zl-proxy")).toBeNull();
    expect(nativeBody).toContain('<script nonce="N99">');
    expect(nativeBody).toContain("zl:wsOpen");
    expect(nativeBody).toContain("^(?:zl|zeolite)-");
    expect(nativeBody).not.toContain(DEFAULT_PROFILE.userAgent);

    setFingerprint(DEFAULT_PROFILE);
    try {
      const req = new Request(reqUrl, { method: "GET" });
      Object.defineProperty(req, "destination", { value: "iframe" });
      transportMock.queue.push(new Response(raw, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
      const resFp = await runFetch(req, "c3");
      expect(resFp.status).toBe(200);
      const body = await resFp.text();
      expect(body).toContain("<script nonce=\"N99\">");
      expect(body).toContain(DEFAULT_PROFILE.userAgent);
      expect(body).toContain("createObjectURL");
    } finally {
      setFingerprint(null);
      if (prevSelf === undefined) delete (globalThis as Record<string, unknown>).self;
      else (globalThis as Record<string, unknown>).self = prevSelf;
    }
  });
});

describe("CF_CHALLENGE_VERBATIM fingerprint consistency", () => {
  it("splices fingerprint into CF_CHALLENGE_VERBATIM HTML when active", async () => {
    initTransform(transformDeps());
    const target = "https://site.example/";
    const reqUrl = ORIGIN + encodeDestLegacy(target);
    const raw = "<!doctype html><html><head><title>Just a moment</title></head><body>challenge</body></html>";
    const prevSelf = (globalThis as Record<string, unknown>).self;
    (globalThis as Record<string, unknown>).self = { location: new URL(ORIGIN + "/") };
    setFingerprint(DEFAULT_PROFILE);
    try {
      const req = new Request(reqUrl, { method: "GET" });
      Object.defineProperty(req, "destination", { value: "document" });
      transportMock.queue.push(new Response(raw, { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", "cf-ray": "999-AMS" } }));
      let captured!: Promise<Response>;
      handleFetch({
        request: req,
        clientId: "cf1",
        resultingClientId: "cf2",
        waitUntil: () => {},
        respondWith: (p: Promise<Response>) => { captured = p; },
      } as unknown as FetchEvent);
      const res = await captured;
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).toContain(DEFAULT_PROFILE.userAgent);
      expect(body).toContain("createObjectURL");
    } finally {
      setFingerprint(null);
      if (prevSelf === undefined) delete (globalThis as Record<string, unknown>).self;
      else (globalThis as Record<string, unknown>).self = prevSelf;
    }
  });
});

describe("CDN_CGI_NATIVE Referer and challenge WS/referrer masking", () => {
  it("preserves full same-origin Referer for bare /cdn-cgi/ challenge frames and respects referrerPolicy", () => {
    const prevSelf = (globalThis as Record<string, unknown>).self;
    (globalThis as Record<string, unknown>).self = { location: new URL(ORIGIN + "/") };
    try {
      const bareRef = ORIGIN + "/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch0/0x4/flexible?lang=auto";
      const init = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch0/0x4/flexible?lang=auto";
      const sameOriginTarget = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/fo/123";
      const reqSame = new Request(ORIGIN + "/cdn-cgi/challenge-platform/h/g/fo/123", {
        method: "POST",
        referrer: bareRef,
        referrerPolicy: "same-origin",
      });
      expect(forwardedHeaders(reqSame, sameOriginTarget, init).get("referer")).toBe(init);

      const crossTarget = "https://other.example/beacon";
      const reqCross = new Request(ORIGIN + "/x", {
        method: "POST",
        referrer: bareRef,
        referrerPolicy: "same-origin",
      });
      expect(forwardedHeaders(reqCross, crossTarget, init).get("referer")).toBeNull();

      const reqNoRef = new Request(ORIGIN + "/cdn-cgi/challenge-platform/h/g/fo/123", {
        method: "POST",
        referrer: bareRef,
        referrerPolicy: "no-referrer",
      });
      expect(forwardedHeaders(reqNoRef, sameOriginTarget, init).get("referer")).toBeNull();
    } finally {
      if (prevSelf === undefined) delete (globalThis as Record<string, unknown>).self;
      else (globalThis as Record<string, unknown>).self = prevSelf;
    }
  });

  it("masks WebSocket via Proxy + toString and spoofs Document.prototype.referrer when provided", () => {
    const html = "<!doctype html><html><head></head><body>ok</body></html>";
    const out = spliceChallengeWs(html, "script-src 'nonce-N7'", "https://www.rokori.com/");
    expect(out).toContain('<script nonce="N7">');
    expect(out).toContain("new Proxy(OWS");
    expect(out).toContain("Document.prototype,'referrer'");
    expect(out).toContain("https://www.rokori.com/");
    expect(out).toContain("function toString() { [native code] }");
    expect(out).toContain("https://www.rokori.com");
    expect(out).toContain("addEventListener");
  });

  it("keeps Turnstile api.js verbatim when requested by a CF_CHALLENGE_VERBATIM client", async () => {
    initTransform(transformDeps());
    const pageTarget = "https://dash.cloudflare.com/login";
    const apiTarget = "https://challenges.cloudflare.com/turnstile/v0/g/abc/api.js?render=explicit";
    const prevSelf = (globalThis as Record<string, unknown>).self;
    (globalThis as Record<string, unknown>).self = {
      location: new URL(ORIGIN + "/"),
      clients: { get: async () => null, matchAll: async () => [] },
    };
    const runFetch = async (req: Request, clientId: string, resultingClientId: string): Promise<Response> => {
      let captured!: Promise<Response>;
      handleFetch({
        request: req,
        clientId,
        resultingClientId,
        waitUntil: () => {},
        respondWith: (p: Promise<Response>) => { captured = p; },
      } as unknown as FetchEvent);
      return await captured;
    };

    try {
      const navReq = new Request(ORIGIN + encodeDestLegacy(pageTarget), { method: "GET" });
      Object.defineProperty(navReq, "mode", { value: "navigate" });
      Object.defineProperty(navReq, "destination", { value: "document" });
      transportMock.queue.push(
        new Response("<!doctype html><html><head></head><body>Just a moment...</body></html>", {
          status: 403,
          headers: { "content-type": "text/html; charset=utf-8", "cf-mitigated": "challenge", "cf-ray": "ray-1" },
        }),
      );
      const navRes = await runFetch(navReq, "chal-old", "chal-new");
      expect(navRes.status).toBe(403);
      const navHtml = await navRes.text();
      expect(navHtml).toContain("challenges.cloudflare.com");
      expect(navHtml).toContain("zl:docCookie");
      expect(VCTX.get("chal-new")?.verbatimChallenge).toBe(true);

      const rawApi = "window.turnstile={href:window.location.href};";
      const apiReq = new Request(ORIGIN + encodeDestLegacy(apiTarget), { method: "GET" });
      Object.defineProperty(apiReq, "destination", { value: "script" });
      transportMock.queue.push(
        new Response(rawApi, {
          status: 200,
          headers: { "content-type": "application/javascript; charset=utf-8" },
        }),
      );
      const apiRes = await runFetch(apiReq, "chal-new", "");
      expect(apiRes.status).toBe(200);
      expect(await apiRes.text()).toBe(rawApi);
    } finally {
      VCTX.clear();
      if (prevSelf === undefined) delete (globalThis as Record<string, unknown>).self;
      else (globalThis as Record<string, unknown>).self = prevSelf;
    }
  });

  it("returns Response.error() instead of synthetic 502 on failed non-navigation /cdn-cgi/ subresource fetches", async () => {
    initTransform(transformDeps());
    const target = "https://brunhild.challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/i/abc/def";
    const reqUrl = ORIGIN + encodeDestLegacy(target);
    const prevSelf = (globalThis as Record<string, unknown>).self;
    (globalThis as Record<string, unknown>).self = { location: new URL(ORIGIN + "/") };
    try {
      let captured!: Promise<Response>;
      const req = new Request(reqUrl, { method: "GET" });
      transportMock.queue.push(new Error("tls handshake eof") as unknown as Response);
      handleFetch({
        request: req,
        clientId: "c1",
        resultingClientId: "",
        waitUntil: () => {},
        respondWith: (p: Promise<Response>) => { captured = p; },
      } as unknown as FetchEvent);
      const res = await captured;
      expect(res.type).toBe("error");
    } finally {
      if (prevSelf === undefined) delete (globalThis as Record<string, unknown>).self;
      else (globalThis as Record<string, unknown>).self = prevSelf;
    }
  });
});
