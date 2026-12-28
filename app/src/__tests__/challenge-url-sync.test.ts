import { describe, expect, it } from "vitest";
import { challengeBridgeScript, spliceChallengeFirewall } from "../transit";

describe("challengeBridgeScript URL sync and iframe cleanup", () => {
  it("queries zl:getEmbedder for top-level challenge frames", () => {
    const js = challengeBridgeScript();
    expect(js).toContain("zl:getEmbedder");
    expect(js).toContain("window.parent===window.top");
  });

  it("clears rawMap and iframes when iframe src is reassigned off CF", () => {
    const js = challengeBridgeScript();
    expect(js).toContain("rawMap.delete(this);iframes.delete(this);");
  });

  it("splices challengeBridgeScript with CSP nonce when zoneHost is present", () => {
    const html = "<html><head></head><body>cf</body></html>";
    const out = spliceChallengeFirewall(html, "whatismyipaddress.com", "script-src 'nonce-abc123'");
    expect(out).toContain('nonce="abc123"');
    expect(out).toContain("zl:getEmbedder");
  });
});
