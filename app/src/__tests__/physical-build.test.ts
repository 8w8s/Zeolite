import { afterEach, describe, expect, it } from "vitest";
import { physicalFullVersion, primePhysicalFullVersion, resetPhysicalFullVersion } from "../chentropy";
import { clientHintsForUa, truthFullVersion } from "../useragent";

const CROS =
  "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const OLDER_WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const REAL_BUILD = "158.0.8127.135";

const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function stubNavigator(ua: string, read?: (hints: string[]) => Promise<Record<string, unknown>>): void {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: read === undefined ? { userAgent: ua } : { userAgent: ua, userAgentData: { getHighEntropyValues: read } },
  });
}

afterEach(() => {
  resetPhysicalFullVersion();
  if (saved) Object.defineProperty(globalThis, "navigator", saved);
  else delete (globalThis as Record<string, unknown>).navigator;
});

describe("truthFullVersion (#888: the padded UA token is not a build)", () => {
  it("reports nothing rather than 158.0.0.0 when the client cannot answer", () => {
    stubNavigator(CROS);
    expect(truthFullVersion(CROS)).toBeNull();
    expect(physicalFullVersion()).toBeNull();
  });

  it("reports the client's own build once it has been read", async () => {
    stubNavigator(CROS, async () => ({ uaFullVersion: REAL_BUILD }));
    expect(await primePhysicalFullVersion()).toBe(REAL_BUILD);
    expect(truthFullVersion(CROS)).toBe(REAL_BUILD);
    const data = clientHintsForUa(CROS, truthFullVersion(CROS));
    expect(data?.uaFullVersion).toBe(REAL_BUILD);
    expect(
      data?.fullVersionList?.filter((b) => b.brand === "Chromium" || b.brand === "Google Chrome").every((b) => b.version === REAL_BUILD),
    ).toBe(true);
  });

  it("keeps a build the user agent already carries", () => {
    stubNavigator(CROS);
    const own = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.109 Safari/537.36";
    expect(truthFullVersion(own)).toBe("120.0.6099.109");
  });

  it("answers for a same-major profile, because the build number is platform independent", async () => {
    stubNavigator(CROS, async () => ({ uaFullVersion: REAL_BUILD }));
    await primePhysicalFullVersion();
    expect(truthFullVersion(WIN)).toBe(REAL_BUILD);
  });

  it("stays silent for a profile on another major version", async () => {
    stubNavigator(CROS, async () => ({ uaFullVersion: REAL_BUILD }));
    await primePhysicalFullVersion();
    expect(truthFullVersion(OLDER_WIN)).toBeNull();
  });

  it("reads once per session and tolerates a runtime without the API", async () => {
    let calls = 0;
    stubNavigator(CROS, async () => {
      calls += 1;
      return { uaFullVersion: REAL_BUILD };
    });
    await primePhysicalFullVersion();
    await primePhysicalFullVersion();
    expect(calls).toBe(1);

    resetPhysicalFullVersion();
    stubNavigator(CROS);
    expect(await primePhysicalFullVersion()).toBeNull();
  });

  it("refuses a value that is not a four-part build", async () => {
    stubNavigator(CROS, async () => ({ uaFullVersion: "158" }));
    expect(await primePhysicalFullVersion()).toBeNull();
    expect(truthFullVersion(CROS)).toBeNull();
  });
});
