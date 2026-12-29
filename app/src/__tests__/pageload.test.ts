import { afterEach, describe, expect, it } from "vitest";
import { bscframeDoc, initScript, siteToken, initSplicePoint, SPA404_WATCHER, BLOCKED_NOTICE_WATCHER, ANCHOR_DL_WATCHER, ENV_PROBE_JS } from "../pageload";
import { b64uEncode, decodePath, setRouteKey, setScheme } from "../codec";

const DEST = "https://real.site/deep/page?q=1";
const DEST2 = "https://other.site/";

describe("siteToken", () => {
  it("is stable per site across pages and reloads", () => {
    expect(siteToken(DEST)).toBe(siteToken("https://real.site/other"));
    expect(siteToken(DEST)).toBe(siteToken(DEST));
  });

  it("differs between sites and never reveals the origin", () => {
    const a = siteToken(DEST);
    const b = siteToken(DEST2);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[a-z0-9]+$/);
    expect(a).not.toContain("real.site");
  });

  it("falls back to one stable token for opaque destinations", () => {
    expect(siteToken("about:blank")).toBe(siteToken("data:text/plain,hi"));
    expect(siteToken("")).toMatch(/^[a-z0-9]+$/);
  });
});
describe("initScript", () => {
  it("injects the opaque site identity, never the destination", () => {
    const s = initScript(DEST, null);

    expect(s).toBe(
      '<script>window.__ZL={"site":"' +
        siteToken(DEST) +
        '","vpath":"/deep/page?q=1"};</script>' +
        "<script>" +
        SPA404_WATCHER +
        "</script><script>" +
        BLOCKED_NOTICE_WATCHER +
        "</script><script>" +
        ANCHOR_DL_WATCHER +
        "</script>",
    );

    expect(s).toContain('"vpath":"/deep/page?q=1"');
    expect(s).not.toContain("real.site");
    expect(s).not.toContain(DEST);
  });

  it("rides the fingerprint profile on the same first chunk", () => {
    const s = initScript(DEST, "/*fp*/");
    expect(s).toBe(
      '<script>window.__ZL={"site":"' +
        siteToken(DEST) +
        '","vpath":"/deep/page?q=1"};</script>' +
        "<script>" +
        SPA404_WATCHER +
        "</script><script>" +
        BLOCKED_NOTICE_WATCHER +
        "</script><script>" +
        ANCHOR_DL_WATCHER +
        '</script><script>/*fp*/</script>',
    );
  });
});

describe("siteToken (keyed mode)", () => {
  const KEY = b64uEncode(new Uint8Array(16).fill(0x5a));

  afterEach(() => setRouteKey(null));

  it("mints a keyed token no origin dictionary can reverse", () => {
    setRouteKey(KEY);
    const a = siteToken(DEST);
    expect(a).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(a).not.toBe(siteToken(DEST2));
    expect(a).not.toContain("real.site");
  });

  it("stays stable per origin and rotates with the key", () => {
    setRouteKey(KEY);
    const a = siteToken(DEST);
    expect(a).toBe(siteToken("https://real.site/other"));
    setRouteKey(b64uEncode(new Uint8Array(16).fill(0x7f)));
    expect(siteToken(DEST)).not.toBe(a);
  });

  it("falls back to the fnv1a token without a key (degraded mode)", () => {
    const legacy = siteToken(DEST);
    setRouteKey(KEY);
    const keyed = siteToken(DEST);
    expect(keyed).not.toBe(legacy);
    setRouteKey(null);
    expect(siteToken(DEST)).toBe(legacy);
  });

  it("initScript injects the keyed identity, never the destination", () => {
    setRouteKey(KEY);
    const s = initScript(DEST, null);
    expect(s).toBe(
      '<script>window.__ZL={"site":"' +
        siteToken(DEST) +
        '","vpath":"/deep/page?q=1"};</script>' +
        "<script>" +
        SPA404_WATCHER +
        "</script><script>" +
        BLOCKED_NOTICE_WATCHER +
        "</script><script>" +
        ANCHOR_DL_WATCHER +
        "</script>",
    );
    expect(s).not.toContain("real.site");
    expect(s).not.toContain(DEST);
  });
});

describe("initScript fragment restore", () => {
  it("restores a redirect fragment in the current engine URL without a route or destination host", () => {
    const s = initScript("https://real.site/deep/page?q=1#target-id", null);
    expect(s).toContain('history.replaceState(history.state,"",location.pathname+location.search+h)');
    expect(s).toContain('document.getElementById(id)');
    expect(s).toContain('"#target-id"');
    expect(s).not.toContain("real.site");
    expect(s).not.toContain("https://");
  });
  it("does not add fragment work when the destination has no fragment", () => {
    const s = initScript(DEST, null);

    expect(s).not.toContain("location.search+h");
  });
});

describe("initScript vpath", () => {
  it("carries the real hostless path, search and hash", () => {
    const s = initScript("https://real.site/a/b?x=1#h", null);
    expect(s).toContain('"vpath":"/a/b?x=1#h"');
    expect(s).not.toContain("real.site");
  });

  it("is empty for opaque destinations", () => {
    expect(initScript("about:blank", null)).toContain('"vpath":""');
    expect(initScript("data:text/plain,hi", null)).toContain('"vpath":""');
  });
});

describe("initSplicePoint (quirks fix)", () => {
  it("splices after a leading doctype", () => {
    expect(initSplicePoint("<!doctype html><html>")).toBe(15);
    expect(initSplicePoint("<!DOCTYPE HTML>\n<html>")).toBe(15);
    expect(initSplicePoint('<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN"><html>')).toBe(50);
  });

  it("skips leading BOM, whitespace and comments", () => {
    expect(initSplicePoint("﻿<!doctype html><p>")).toBe(16);
    expect(initSplicePoint("  \n\t<!doctype html><p>")).toBe(19);
    expect(initSplicePoint("<!-- hi -->\n<!doctype html><p>")).toBe(27);
    expect(initSplicePoint("<!--a--><!--b--><!doctype html>")).toBe(31);
  });

  it("skips an XML prolog (bogus comment) before the doctype", () => {
    const prolog = '<?xml version="1.0" encoding="UTF-8"?>';
    expect(initSplicePoint(prolog + "<!DOCTYPE html><p>")).toBe(prolog.length + 15);
    expect(initSplicePoint("<?xml version='1.0'?>\n<!doctype html><p>")).toBe(37);
    expect(initSplicePoint("<?xml version=\"1.0\"?><p>")).toBe(0);
    expect(initSplicePoint("<?xml version=\"1.0\"")).toBeNull();
  });

  it("returns null while a doctype is split across chunks", () => {
    expect(initSplicePoint("<!doctype ht")).toBeNull();
    expect(initSplicePoint("<!doctype html")).toBeNull();
    expect(initSplicePoint("  <!-- st")).toBeNull();
    expect(initSplicePoint("<!")).toBeNull();
    expect(initSplicePoint("")).toBeNull();
  });

  it("decides at end of stream what the held head could not", () => {
    expect(initSplicePoint("<!doctype ht", true)).toBe(0);
    expect(initSplicePoint("  <!-- st", true)).toBe(0);
    expect(initSplicePoint("", true)).toBe(0);
  });

  it("places at stream start when no doctype can follow", () => {
    expect(initSplicePoint("<p>hello")).toBe(0);
    expect(initSplicePoint("plain text")).toBe(0);
    expect(initSplicePoint("<!CDATA[x")).toBe(0);
    expect(initSplicePoint("<!-- c --><div>")).toBe(0);
  });
});

describe("initScript location-origin flag", () => {
  it("rides the init for gated sites only, without destination data", () => {
    const s = initScript(DEST, null, "virtual");
    expect(s).toContain('"locationOrigin":"virtual"');

    expect(s).not.toContain(DEST);
    expect(s).not.toContain("real.site");
    const plain = initScript(DEST, null);
    expect(plain).not.toContain("locationOrigin");
    expect(initScript(DEST, null, "native")).not.toContain("locationOrigin");
  });

  it("emits a page-decodable voSeed even under custom scheme and keyed routes", () => {
    const KEY = b64uEncode(new Uint8Array(16).fill(0x5a));
    setScheme("/zl/");
    setRouteKey(KEY);
    let s = "";
    try {
      s = initScript(DEST, null, "virtual");
    } finally {
      setScheme("/j/");
      setRouteKey(null);
    }
    const m = s.match(/"voSeed":"([^"]+)"/);
    expect(m).not.toBeNull();
    expect(decodePath(m![1])).toBe("https://real.site");
  });

  it("rides the eval-shim arm key only on explicit opt-in (run 18)", () => {
    expect(initScript(DEST, null, "virtual", "on")).toContain('"evalShim":"on"');

    expect(initScript(DEST, null, "virtual")).not.toContain("evalShim");
    expect(initScript(DEST, null, "virtual", "off")).not.toContain("evalShim");
  });
});

describe("bscframe sentinel scope (run 23)", () => {
  it("matches only the bscframe sentinel path", () => {
    expect(bscframeDoc("https://accounts.google.com/_/bscframe")).toBe(true);
    expect(bscframeDoc("https://accounts.google.com/_/bscframe?x=1")).toBe(true);
    expect(bscframeDoc("https://accounts.google.com/v3/signin/identifier")).toBe(false);
    expect(bscframeDoc("https://accounts.google.com/_/bscframe/x")).toBe(false);
    expect(bscframeDoc("https://engine.host/j/opaque")).toBe(false);
    expect(bscframeDoc("not-a-url")).toBe(false);
  });

  it("emits the eval-proxy arm only when passed on", () => {
    expect(initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on")).toContain('"evalProxy":"on"');
    const page = initScript("https://accounts.google.com/v3/signin/identifier", null, "virtual", "on", "off");
    expect(page).not.toContain("evalProxy");
    expect(page).toContain('"evalShim":"on"');
  });

  it("emits the split renamer arm key only when passed on (run 28)", () => {
    expect(initScript(DEST, null, "virtual", "off", "off", false, "on")).toContain('"evalShimRenamer":"on"');
    expect(initScript(DEST, null, "virtual")).not.toContain("evalShimRenamer");
    expect(initScript(DEST, null, "virtual", "off", "off", false, "off")).not.toContain("evalShimRenamer");
  });

  it("carries ancPath on the marked sentinel document only (b8)", () => {
    const sentinel = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on", false, "off", "off", "on", "off", "/v3/signin/identifier?continue=x&hl=en#top");
    expect(sentinel).toContain('"ancPath":"/v3/signin/identifier?continue=x&hl=en#top"');
    const sentinel2 = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "off", "off", false, "off", "on", "on", "off", "/v3/signin/challenge/pwd");
    expect(sentinel2).toContain('"ancPath":"/v3/signin/challenge/pwd"');

    const page = initScript("https://accounts.google.com/v3/signin/identifier", null, "virtual", "on", "off", false, "off", "off", "off", "off", "/v3/signin/identifier");
    expect(page).not.toContain("ancPath");
    const plain = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "off", "off", false, "off", "off", "off", "off", "/v3/signin/identifier");
    expect(plain).not.toContain("ancPath");
    expect(initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on")).not.toContain("ancPath");
  });

  it("drops a non-path ancPath (fail-closed, never guessed) (b8)", () => {
    const s = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on", false, "off", "off", "on", "off", "https://evil.example/v3/signin/identifier");
    expect(s).not.toContain("ancPath");
    const empty = initScript("https://accounts.google.com/_/bscframe", null, "virtual", "on", "on", false, "off", "off", "on", "off", "");
    expect(empty).not.toContain("ancPath");
  });
});

describe("sign-in environment probe", () => {
  const IDENT = "https://accounts.google.com/v3/signin/identifier?continue=https://www.google.com/";
  type Post = { type?: string; env?: Record<string, unknown> };
  const fakeWin = (posted: Post[]) => ({
    navigator: {
      userAgent: "Mozilla/5.0 (X11; CrOS x86_64 16868.39.0) Chrome/143.0.0.0 Safari/537.36",
      platform: "Linux x86_64",
      webdriver: false,
      language: "en-US",
      languages: ["en-US", "en"],
      hardwareConcurrency: 8,
      deviceMemory: 8,
      plugins: { length: 5 },
      mimeTypes: { length: 2 },
      pdfViewerEnabled: true,
      cookieEnabled: true,
      serviceWorker: { controller: { postMessage: (m: Post) => posted.push(m) } },
      userAgentData: {
        brands: [{ brand: "Chromium", version: "143" }],
        platform: "Chrome OS",
        mobile: false,
        getHighEntropyValues: () => Promise.resolve({ platformVersion: "16868.39.0", architecture: "x86" }),
      },
    },
    screen: { width: 1280, height: 800, availWidth: 1280, availHeight: 800, colorDepth: 24 },
    location: { origin: "https://engine.example", host: "engine.example" },
    document: { referrer: "" },
    devicePixelRatio: 1,
    crossOriginIsolated: false,
    __ZL: { site: "abc" },
    chrome: {},
    setTimeout: () => 0,
  });

  it("rides the identity document only, not every page", () => {
    expect(initScript(IDENT, null)).toContain("zl:envProbe");
    expect(initScript(DEST, null)).not.toContain("zl:envProbe");
  });

  it("reports what the page itself can see, high entropy included", async () => {
    const posted: Post[] = [];
    new Function("window", ENV_PROBE_JS)(fakeWin(posted));
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.length).toBe(1);
    const env = posted[0].env ?? {};
    expect(posted[0].type).toBe("zl:envProbe");
    expect(env.uap).toBe("Chrome OS");
    expect(String(env.ua)).toContain("CrOS");
    expect((env.he as { platformVersion?: string }).platformVersion).toBe("16868.39.0");
    expect(env.zl).toBe(true);
    expect(env.plug).toBe(5);
  });

  it("re-snapshots the identity the page ends up with", async () => {
    const posted: Post[] = [];
    const win = fakeWin(posted) as unknown as {
      navigator: Record<string, unknown> & { userAgentData: { getHighEntropyValues: () => Promise<Record<string, unknown>> } };
    };
    /* the identity script is spliced in behind this probe, so it patches
       the same navigator between the first snapshot and the send. */
    win.navigator.userAgentData.getHighEntropyValues = () => {
      win.navigator.userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36";
      win.navigator.language = "en-US";
      win.navigator.languages = ["en-US", "en"];
      return Promise.resolve({ platformVersion: "10.0.0" });
    };
    new Function("window", ENV_PROBE_JS)(win);
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.length).toBe(1);
    const env = posted[0].env ?? {};
    expect(String(env.ua)).toContain("CrOS");
    expect((env.he as { platformVersion?: string }).platformVersion).toBe("10.0.0");
    const now = env.now as Record<string, unknown>;
    expect(String(now.ua)).toContain("Windows NT 10.0");
    expect(now.lang).toBe("en-US");
    expect(now.langs).toBe("en-US,en");
  });
});
