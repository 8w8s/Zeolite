import { describe, expect, it } from "vitest";
import { provableNonDispatch, type WispDispatchEvidence } from "../libcurl-transport-vendored";

const ev = (live: number, opened: number): WispDispatchEvidence => ({ live, opened });

describe("provableNonDispatch", () => {
  it("proves non-dispatch when no socket existed, none opened, and none exists now", () => {
    expect(provableNonDispatch(ev(0, 7), ev(0, 7))).toBe(true);
  });

  it("refuses when a socket was live at dispatch", () => {
    expect(provableNonDispatch(ev(1, 7), ev(0, 7))).toBe(false);
  });

  it("refuses when a socket opened during the window and then closed", () => {
    expect(provableNonDispatch(ev(0, 7), ev(0, 8))).toBe(false);
  });

  it("refuses while a socket is still live", () => {
    expect(provableNonDispatch(ev(0, 7), ev(1, 7))).toBe(false);
  });
});
