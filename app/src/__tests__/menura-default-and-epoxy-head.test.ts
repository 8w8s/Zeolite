import { describe, expect, it } from "vitest";
import { menuraWispMode, transportProfile } from "../config";
import { transportNegotiation } from "../wisp-auth";
import {
  currentEngine,
  effectiveEpoxyIdentity,
  epoxyVoiceDefaultForUserAgent,
  setEpoxyIdentityVoice,
  setEpoxyUserAgent,
} from "../libcurl-transport-vendored";

describe("menura default profile, epoxy default engine, and boot TLS voice", () => {
  it("defaults transport profile to menura (WISP mode off) and engine to epoxy", () => {
    expect(transportProfile()).toBe("menura");
    expect(menuraWispMode()).toBe(false);
    expect(transportNegotiation().profile).toBe("menura");
    expect(transportNegotiation().wispMode).toBe(false);
    expect(currentEngine()).toBe("epoxy");
  });

  it("maps Chrome OS Chrome 158 UA to chromium TLS voice (1)", () => {
    const ua =
      "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
    setEpoxyUserAgent(ua);
    setEpoxyIdentityVoice(epoxyVoiceDefaultForUserAgent(ua));
    expect(effectiveEpoxyIdentity()).toBe(1);
    setEpoxyIdentityVoice(null);
    setEpoxyUserAgent("");
  });
});
