import { describe, expect, it } from "vitest";
import { DEFAULT_PROFILE } from "../fingerprint";
import { clientHintsForUa } from "../useragent";

describe("default profile identity", () => {
  it("ships the major version our TLS profile imitates", () => {
    expect(DEFAULT_PROFILE.userAgent).toContain("Chrome/158.0.0.0");
  });

  it("derives client hints that agree with that user agent", () => {
    const hints = clientHintsForUa(DEFAULT_PROFILE.userAgent);
    expect(hints).not.toBeNull();
    expect(hints!.uaFullVersion?.startsWith("158.")).toBe(true);
    const chrome = hints!.brands.find((b) => b.brand === "Google Chrome");
    expect(chrome?.version).toBe("158");
  });
});