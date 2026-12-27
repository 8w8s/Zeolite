import { afterEach, describe, expect, it } from "vitest";
import {
  MENURA_SUBPROTOCOL,
  configureTransportNegotiation,
  nativeEarlyActive,
  nativeEarlyEnabled,
} from "../wisp-auth";

describe("menura NATIVE (0x48) early data gate", () => {
  afterEach(() => configureTransportNegotiation("menura"));

  it("needs the subprotocol and 0x48 in the relay info", () => {
    expect(nativeEarlyEnabled(MENURA_SUBPROTOCOL, [0x40, 0x48, 0x49])).toBe(true);
    expect(nativeEarlyEnabled(MENURA_SUBPROTOCOL, [0x49])).toBe(false);
    expect(nativeEarlyEnabled(MENURA_SUBPROTOCOL, [])).toBe(false);
    expect(nativeEarlyEnabled("wisp", [0x48])).toBe(false);
    expect(nativeEarlyEnabled(undefined, [0x48])).toBe(false);
  });

  it("stays off until a relay advertises it and clears on profile change", () => {
    expect(nativeEarlyActive()).toBe(false);
    configureTransportNegotiation("menura");
    expect(nativeEarlyActive()).toBe(false);
    expect((globalThis as Record<string, unknown>).__zlWispNative).toBe(false);
  });
});
