import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { establishContext } from "../vctx";
import { VCTX } from "../swstate";
import { navStoreReset } from "../navstore";
import { isOuterAnubisPath, isStrayTopLevelLoad, shouldRecaptureStrayTopLevel } from "../stray-toplevel";

describe("outer Anubis gate bypass", () => {
  const ORIGIN = "https://shell.example";
  const ANUBIS_PASS = ORIGIN + "/.within.website/x/cmd/anubis/api/pass-challenge?id=abc&redir=%2F";

  const mkEvent = (url: string, opts: { clientId?: string; referrer?: string } = {}) =>
    ({
      request: {
        url,
        method: "GET",
        mode: "navigate",
        destination: "document",
        referrer: opts.referrer ?? "",
        headers: new Headers(),
      },
      clientId: opts.clientId ?? "",
      resultingClientId: "",
      respondWith: vi.fn(),
      waitUntil: vi.fn(),
    }) as unknown as FetchEvent;

  beforeEach(() => {
    VCTX.clear();
    navStoreReset();
    vi.stubGlobal("self", {
      location: { origin: ORIGIN },
      registration: { scope: ORIGIN + "/" },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("wires isOuterAnubisPath before stray recapture in sw.ts", () => {
    const sw = readFileSync(new URL("../sw.ts", import.meta.url), "utf8");
    const lis = sw.indexOf('self.addEventListener("fetch"');
    const bypassAt = sw.indexOf("isOuterAnubisPath(e, cu)", lis);
    const guardAt = sw.indexOf("shouldRecaptureStrayTopLevel(e)", lis);
    expect(bypassAt).toBeGreaterThan(lis);
    expect(bypassAt).toBeLessThan(guardAt);
  });

  it("does not flag /.within.website/ as a stray top-level load", () => {
    expect(isStrayTopLevelLoad("GET", "navigate", "document", "/.within.website/x/cmd/anubis/api/pass-challenge", "?id=abc", "/")).toBe(false);
  });

  it("bypasses outer Anubis pass-challenge for unproxied clients", () => {
    const ev = mkEvent(ANUBIS_PASS, { clientId: "anubis-gate-1", referrer: ORIGIN + "/" });
    expect(isOuterAnubisPath(ev, new URL(ANUBIS_PASS))).toBe(true);
    expect(shouldRecaptureStrayTopLevel(ev)).toBe(false);
  });

  it("keeps /.within.website/ inside the proxy engine for proxied clients", () => {
    establishContext(VCTX, "proxied-tab-1", "https://upstream.example/", "window", false, true, false);
    const ev = mkEvent(ANUBIS_PASS, { clientId: "proxied-tab-1", referrer: ORIGIN + "/" });
    expect(isOuterAnubisPath(ev, new URL(ANUBIS_PASS))).toBe(false);
  });
});
