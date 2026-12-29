import { describe, expect, it } from "vitest";
import { acceptLanguageValue, DEFAULT_LANGUAGES, nativeLanguages } from "../origin";
import { fingerprintScript, DEFAULT_PROFILE } from "../fingerprint";

describe("locale leak and Intl spoofing fixes", () => {
  it("does not leak host navigator.languages when called with DEFAULT_LANGUAGES", () => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { languages: ["nb", "en-US", "en"] },
      configurable: true,
    });
    try {
      expect(acceptLanguageValue(DEFAULT_LANGUAGES)).toBe("en-US,en;q=0.9");
    } finally {
      if (prev) Object.defineProperty(globalThis, "navigator", prev);
    }
  });

  it("nativeLanguages mirrors navigator and falls back when it is empty", () => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const stub = (value: unknown) => Object.defineProperty(globalThis, "navigator", { value, configurable: true });
    try {
      stub({ languages: ["nb", "en"] });
      expect(acceptLanguageValue(nativeLanguages())).toBe("nb,en;q=0.9");
      stub({ languages: [], language: "de" });
      expect(nativeLanguages()).toEqual(["de"]);
      stub({ languages: [], language: "" });
      expect(nativeLanguages()).toEqual(DEFAULT_LANGUAGES);
    } finally {
      if (prev) Object.defineProperty(globalThis, "navigator", prev);
    }
  });

  it("handles undefined timeZone option, default Intl locale, and Date.prototype.toDateString", () => {
    const js = fingerprintScript(DEFAULT_PROFILE);
    expect(js).toContain("o.timeZone === undefined");
    expect(js).toContain("Date.prototype.toDateString");
    expect(js).toContain('var zlLoc = "en-US"');
  });
});
