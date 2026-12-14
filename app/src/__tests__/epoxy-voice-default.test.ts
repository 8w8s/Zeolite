import { describe, expect, it } from "vitest";
import { DEFAULT_PROFILE } from "../fingerprint";
import { epoxyIdentityVoiceOf, epoxyVoiceDefaultForUserAgent } from "../libcurl-transport-vendored";

const EDGE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0";
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0";

describe("default tls voice", () => {
  it("speaks chromium for the default profile", () => {
    expect(epoxyVoiceDefaultForUserAgent(DEFAULT_PROFILE.userAgent)).toBe(1);
  });

  it("covers the other browser strings we ship", () => {
    expect(epoxyVoiceDefaultForUserAgent(EDGE)).toBe(1);
    expect(epoxyVoiceDefaultForUserAgent(FIREFOX)).toBe(2);
  });

  it("stays native for anything that is not a browser", () => {
    expect(epoxyVoiceDefaultForUserAgent("curl/8.5.0")).toBe(0);
    expect(epoxyVoiceDefaultForUserAgent("")).toBe(0);
    expect(epoxyVoiceDefaultForUserAgent("Mozilla/5.0 (compatible; SomeBot/1.0)")).toBe(0);
  });

  it("leaves the derived default reachable only when no voice was asked for", () => {
    expect(epoxyIdentityVoiceOf(undefined)).toBe(null);
    expect(epoxyIdentityVoiceOf("native")).toBe(0);
    expect(epoxyIdentityVoiceOf("chromium")).toBe(1);
  });
});