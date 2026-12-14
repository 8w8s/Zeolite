import { describe, expect, it } from "vitest";
import { mintsContextHandle } from "../request";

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
});
