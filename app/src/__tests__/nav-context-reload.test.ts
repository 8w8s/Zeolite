import { describe, expect, it } from "vitest";
import { mintsContextHandle, samePageDest } from "../request";

describe("context route minting (#851)", () => {
  it("never mints a handle for a reload of a context route", () => {
    expect(mintsContextHandle("GET", "navigate", false, true)).toBe(false);
  });
  it("mints for a fresh navigate that carries no handle token", () => {
    expect(mintsContextHandle("GET", "navigate", false, false)).toBe(true);
  });
  it("leaves a navigate that already carries a handle token alone", () => {
    expect(mintsContextHandle("GET", "navigate", true, false)).toBe(false);
    expect(mintsContextHandle("GET", "navigate", true, true)).toBe(false);
  });
  it("ignores non-navigate and non-GET traffic", () => {
    expect(mintsContextHandle("POST", "navigate", false, false)).toBe(false);
    expect(mintsContextHandle("GET", "cors", false, false)).toBe(false);
    expect(mintsContextHandle("GET", "no-cors", false, false)).toBe(false);
  });
  it("treats a page asking for its own page as the same page", () => {
    expect(samePageDest("https://x.com/", "https://x.com/")).toBe(true);
    expect(samePageDest("https://x.com/home", "https://x.com/home")).toBe(true);
    expect(samePageDest("https://x.com/home", "https://x.com/home?lang=en")).toBe(false);
    expect(samePageDest("https://x.com/home", "https://x.com/explore")).toBe(false);
    expect(samePageDest("https://x.com/home", "https://mobile.x.com/home")).toBe(false);
    expect(samePageDest("not a url", "https://x.com/")).toBe(false);
  });
});
