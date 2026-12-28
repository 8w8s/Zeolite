import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { decodeClientUrl, encodeDestLegacy } from "../codec";
import { mapLocationHeader, mapRefreshHeader } from "../headers";
import swSource from "../sw.ts?raw";

describe("SW core audit regression tests", () => {
  it("awaits cookies wasm before jarLoad and hydrates navstore on startup", () => {
    expect(swSource).toContain("cookiesWasmReady.then(() => jarLoad())");
    expect(swSource).toContain("navHydrate()");
    expect(swSource).toContain("strayTopLevelLoadIsBreakout(e).catch(() => false)");
  });

  it("does not produce double-? URLs in decodeClientUrl when destination already has a query", () => {
    const legacy = encodeDestLegacy("https://example.com/path?a=1");
    const decoded = decodeClientUrl(new URL(legacy + "?b=2", "https://proxy.test"));
    expect(decoded).toBe("https://example.com/path?a=1&b=2");
  });

  it("rejects non-http(s) schemes in Location and Refresh headers", () => {
    const h1 = new Headers({ location: "javascript:alert(1)" });
    mapLocationHeader(h1, "https://example.com/");
    expect(h1.get("location")).toBeNull();

    const h2 = new Headers({ refresh: "0; url=javascript:alert(1)" });
    mapRefreshHeader(h2, "https://example.com/");
    expect(h2.get("refresh")).toBeNull();

    const h3 = new Headers({ location: "/next?ok=1" });
    mapLocationHeader(h3, "https://example.com/");
    expect(h3.get("location")).not.toBeNull();
  });
});
