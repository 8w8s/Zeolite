import { describe, expect, it } from "vitest";
import { challengeBridgeScript, spliceChallengeFingerprint, spliceChallengeWs } from "../transit";

describe("challenge verbatim shim fixes", () => {
  it("challengeBridgeScript deletes cookies on negative max-age and past expires", () => {
    const src = challengeBridgeScript();
    // negative max-age and past expires must both be handled
    expect(src).toMatch(/max-age\\s\*=\\s\*-\\d|max-age.*<=0|parseFloat|Date\.parse/);
    expect(src).toMatch(/expires/i);
  });

  it("challengeWsScript delivers messages during CLOSING and counts Blob.size", () => {
    const html = spliceChallengeWs("<html><head></head></html>");
    expect(html).toContain("else if(m.ev==='message'){if(st>=3)return;");
    expect(html).toContain("data.size");
  });

  it("spliceChallengeFingerprint works when fpDoc does not end with })();", () => {
    const html = spliceChallengeFingerprint(
      "<html><head></head></html>",
      "globalThis.__fpRan = 1;",
      "globalThis.__wfpRan = 1;",
    );
    const m = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(m).not.toBeNull();
    // must not throw ReferenceError for zlNat when evaluated standalone
    const fn = new Function(m![1]);
    expect(() => fn()).not.toThrow();
    expect(html).toContain("typeof zlNat");
  });
});
