import { afterEach, describe, expect, it } from "vitest";
import { physicalPlatformVersion, primePhysicalFullVersion, resetPhysicalFullVersion } from "../chentropy";
import { clientHintsForUa } from "../useragent";
import { acceptChHintsFor, applyAcceptedChUa, applyChUa, noteUpstreamAcceptCh } from "../origin";

const CROS =
  "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const LINUX =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";

const REAL_BUILD = "158.0.8127.135";
const CROS_BUILD = "16868.39.0";
const GOOGLE_ACCEPT_CH =
  "Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Model, Sec-CH-UA-WoW64, Sec-CH-UA-Form-Factors, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version";
const ACCOUNTS = "https://accounts.google.com/v3/signin/identifier?hl=en";

const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function stubNavigator(ua: string, read?: (hints: string[]) => Promise<Record<string, unknown>>): void {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: read === undefined ? { userAgent: ua } : { userAgent: ua, userAgentData: { getHighEntropyValues: read } },
  });
}

function crosClient(platformBuild: string) {
  return async (hints: string[]) => {
    const out: Record<string, unknown> = {};
    if (hints.includes("uaFullVersion")) out.uaFullVersion = REAL_BUILD;
    if (hints.includes("platformVersion")) out.platformVersion = platformBuild;
    return out;
  };
}

afterEach(() => {
  resetPhysicalFullVersion();
  if (saved) Object.defineProperty(globalThis, "navigator", saved);
  else delete (globalThis as Record<string, unknown>).navigator;
});

describe("accepted client hints (#890: a browser answers all nine)", () => {
  it("reports a form factor and wow64 for every desktop profile, and a browser never omits them", () => {
    stubNavigator(LINUX);
    expect(clientHintsForUa(LINUX)?.formFactors).toEqual(["Desktop"]);
    expect(clientHintsForUa(LINUX)?.wow64).toBe(false);

    const win = clientHintsForUa(WIN);
    expect(win?.formFactors).toEqual(["Desktop"]);
    expect(win?.wow64).toBe(false);

    const android = clientHintsForUa(ANDROID);
    expect(android?.formFactors).toEqual(["Mobile"]);
    expect(android?.wow64).toBeUndefined();
  });

  it("takes the ChromeOS platform build from the client, because the user agent only carries the frozen token", async () => {
    stubNavigator(CROS, crosClient(CROS_BUILD));
    await primePhysicalFullVersion();
    expect(physicalPlatformVersion()).toBe(CROS_BUILD);
    const data = clientHintsForUa(CROS, REAL_BUILD);
    expect(data?.platformVersion).toBe(CROS_BUILD);
    expect(data?.uaFullVersion).toBe(REAL_BUILD);
  });

  it("never borrows a ChromeOS build for another platform, and never invents one", async () => {
    stubNavigator(LINUX, crosClient(CROS_BUILD));
    await primePhysicalFullVersion();
    expect(clientHintsForUa(CROS)?.platformVersion).toBeUndefined();
    expect(clientHintsForUa(LINUX)?.platformVersion).toBeUndefined();
    expect(clientHintsForUa(WIN)?.platformVersion).toBe("10.0.0");
  });

  it("sends the low entropy trio before accept-ch and the whole accepted set after it", async () => {
    stubNavigator(CROS, crosClient(CROS_BUILD));
    await primePhysicalFullVersion();

    const headers = new Headers();
    applyChUa(headers, CROS, false);
    expect(headers.get("sec-ch-ua-platform")).toBe('"Chrome OS"');
    expect(headers.get("sec-ch-ua-full-version")).toBeNull();
    expect(headers.get("sec-ch-ua-form-factors")).toBeNull();
    expect(headers.get("sec-ch-ua-platform-version")).toBeNull();

    noteUpstreamAcceptCh(ACCOUNTS, new Headers({ "accept-ch": GOOGLE_ACCEPT_CH }));
    expect(acceptChHintsFor(ACCOUNTS).length).toBe(9);

    await applyAcceptedChUa(headers, ACCOUNTS, CROS, false);
    expect(headers.get("sec-ch-ua-form-factors")).toBe('"Desktop"');
    expect(headers.get("sec-ch-ua-platform-version")).toBe('"' + CROS_BUILD + '"');
    expect(headers.get("sec-ch-ua-wow64")).toBe("?0");
    expect(headers.get("sec-ch-ua-full-version")).toBe('"' + REAL_BUILD + '"');
    expect(headers.get("sec-ch-ua-arch")).toBe('"x86"');
    expect(headers.get("sec-ch-ua-bitness")).toBe('"64"');
  });

  it("still answers form factors and wow64 when the platform build is unknown", async () => {
    stubNavigator(LINUX);
    await primePhysicalFullVersion();
    const headers = new Headers();
    applyChUa(headers, CROS, false);
    noteUpstreamAcceptCh("https://id.example.test/login", new Headers({ "accept-ch": GOOGLE_ACCEPT_CH }));
    await applyAcceptedChUa(headers, "https://id.example.test/login", CROS, false);
    expect(headers.get("sec-ch-ua-form-factors")).toBe('"Desktop"');
    expect(headers.get("sec-ch-ua-wow64")).toBe("?0");
    expect(headers.get("sec-ch-ua-platform-version")).toBeNull();
  });
});
