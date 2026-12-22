import { physicalFullVersion, physicalPlatformVersion } from "./chentropy";

export interface UaBrand { brand: string; version: string }
export interface UaIdentity {
  brands: UaBrand[]; mobile: boolean; platform: string;
  uaFullVersion?: string; fullVersionList?: UaBrand[];
  architecture?: string; bitness?: string;
  platformVersion?: string; model?: string; wow64?: boolean; formFactors?: string[];
}

function chPlatform(ua: string): string {
  if (/Windows NT/.test(ua)) return "Windows";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "Chrome OS";

  if (/iPhone|iPad/.test(ua)) return "iOS";
  if (/Macintosh|Mac OS X/.test(ua)) return "macOS";
  if (/Linux|X11/.test(ua)) return "Linux";
  return "";
}

function platformVersionForUa(ua: string): string | undefined {
  let m = /Windows NT (\d+)\.(\d+)/.exec(ua);
  if (m) return m[1] + "." + m[2] + ".0";
  m = /Android (\d+)/.exec(ua);
  if (m) return m[1] + ".0.0";
  m = /Mac OS X (\d+)_(\d+)(?:_(\d+))?/.exec(ua);
  if (m) return m[1] + "." + m[2] + "." + (m[3] ?? "0");
  return undefined;
}

/**
 * The platform build a ChromeOS profile must report (#890).
 *
 * Chrome freezes the CrOS token inside the user agent (14541.0.0) and
 * answers the real build only through high entropy values, so the user
 * agent cannot supply it. Borrow the client's own answer, and only when
 * the client is itself ChromeOS: the number names a specific image, so
 * putting it on another platform's profile would replace one
 * contradiction with another. Unknown stays unknown.
 */
function physicalCrosPlatformVersion(platform: string): string | undefined {
  if (platform !== "Chrome OS") return undefined;
  if (!/CrOS/.test(physicalUserAgent() ?? "")) return undefined;
  return physicalPlatformVersion() ?? undefined;
}

const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const GREASE_VERSIONS = ["8", "99", "24"];

function greasedBrand(major: number): string {
  return (
    "Not" +
    GREASE_CHARS[major % GREASE_CHARS.length] +
    "A" +
    GREASE_CHARS[(major + 1) % GREASE_CHARS.length] +
    "Brand"
  );
}

function shuffledBrands<T>(list: T[], major: number): T[] {
  const orders3 = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const order =
    list.length === 3 ? orders3[major % orders3.length] : [major % 2, (major + 1) % 2];
  const out: T[] = new Array(list.length);
  for (let i = 0; i < order.length; i++) out[order[i]] = list[i];
  return out;
}

export function clientHintsForUa(userAgent: string, fullVersionHint?: string | null): UaIdentity | null {
  const m = /(?:Chrome|Chromium)\/(\d+(?:\.\d+){0,3})(?=[^\d.]|$)/.exec(userAgent);
  if (!m) return null;
  const major = Number(m[1].split(".")[0]);
  if (!Number.isSafeInteger(major)) return null;
  const entries: UaBrand[] = [
    { brand: greasedBrand(major), version: GREASE_VERSIONS[major % GREASE_VERSIONS.length] },
    { brand: "Chromium", version: String(major) },
  ];
  if (/Edg\/\d+/.test(userAgent)) entries.push({ brand: "Microsoft Edge", version: String(major) });
  else if (/Chrome\/\d+/.test(userAgent)) entries.push({ brand: "Google Chrome", version: String(major) });
  const brands = shuffledBrands(entries, major);
  const platform = chPlatform(userAgent);
  const data: UaIdentity = { brands, mobile: /Android.+Mobile|iPhone/.test(userAgent), platform };
  const hintMajor = fullVersionHint ? Number(fullVersionHint.split(".")[0]) : NaN;
  const explicitFull = /^\d+\.\d+\.\d+\.\d+$/.test(m[1]) && m[1] !== major + ".0.0.0" ? m[1] : null;
  const full =
    explicitFull ??
    (fullVersionHint && hintMajor === major
      ? fullVersionHint
      : /^\d+\.\d+\.\d+\.\d+$/.test(m[1])
        ? m[1]
        : undefined);
  if (full) {
    data.uaFullVersion = full;
    data.fullVersionList = brands.map((b) => ({ brand: b.brand, version: b.brand === "Chromium" || b.brand === "Google Chrome" || b.brand === "Microsoft Edge" ? full : b.version + ".0.0.0" }));
  }

  if (/aarch64|arm64/i.test(userAgent)) { data.architecture = "arm"; data.bitness = "64"; }
  else if (/x64|x86_64|amd64/i.test(userAgent)) { data.architecture = "x86"; data.bitness = "64"; }
  else if (/i[3-6]86/.test(userAgent)) { data.architecture = "x86"; data.bitness = "32"; }

  const platformVersion = platformVersionForUa(userAgent) ?? physicalCrosPlatformVersion(platform);
  if (platformVersion !== undefined) data.platformVersion = platformVersion;
  if (platform === "Windows" || platform === "macOS" || platform === "Linux" || platform === "Chrome OS") {
    data.model = "";
    data.wow64 = /WOW64/i.test(userAgent);
  }
  data.formFactors = data.mobile ? ["Mobile"] : ["Desktop"];
  return data;
}

export function chromeFullVersionOf(userAgent: string): string | null {
  const m = /(?:Chrome|Chromium)\/(\d+(?:\.\d+){3})(?![\d.])/.exec(userAgent);
  return m ? m[1] : null;
}

const REDUCED_BUILD = /^\d+\.0\.0\.0$/;

/**
 * The full version to report as this client's build (#888).
 *
 * `chromeFullVersionOf` answers the user agent token, which modern Chrome
 * pads to `x.0.0.0`. That token is a major version wearing four parts, not a
 * build, and reporting it as one claims a browser nobody ships. A UA that
 * carries its own build keeps it; otherwise, when the profile is this client,
 * the client's own high entropy answer wins; otherwise unknown.
 */
export function truthFullVersion(userAgent: string | null | undefined): string | null {
  const token = userAgent ? chromeFullVersionOf(userAgent) : null;
  if (token !== null && !REDUCED_BUILD.test(token)) return token;
  const physical = physicalUserAgent();
  const physicalToken = physical ? chromeFullVersionOf(physical) : null;
  if (token !== null && physicalToken !== null && token === physicalToken) return physicalFullVersion();
  return null;
}

function physicalUserAgent(): string | null {
  try {
    const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
    return typeof ua === "string" && ua !== "" ? ua : null;
  } catch {
    return null;
  }
}

export function formatUaBrands(brands: UaBrand[]): string {
  return brands.map((b) => JSON.stringify(b.brand) + ";v=" + JSON.stringify(b.version)).join(", ");
}

export function userAgentDataScript(userAgent: string, navigatorPrototype: string, fullVersionHint?: string | null): string {
  const data = clientHintsForUa(userAgent, fullVersionHint);
  if (!data) return `if ("userAgentData" in globalThis.navigator) prop(${navigatorPrototype}, "userAgentData", function () { return undefined; });`;
  return `try {
  var zlUaData = globalThis.navigator.userAgentData;
  /* #540: the captured instance is a throwaway in modern Chromium; the
     prototype is the only surface every later read inherits. */
  var zlUaProto = zlUaData ? Object.getPrototypeOf(zlUaData) : null;
  /* A base-Object prototype means the value is not a real
     NavigatorUAData (a page shim or a stub); patching it would put
     getters on every object in the realm, so stay native. */
  if (zlUaProto && zlUaProto !== Object.prototype) {
    var zlUaIdentity = ${JSON.stringify(data)};
    var zlUaCopy = function (v) { return Array.isArray(v) ? v.map(function (b) { return b && typeof b === "object" ? { brand: b.brand, version: b.version } : b; }) : v; };
    var zlUaLow = function () { return { brands: zlUaCopy(zlUaIdentity.brands), mobile: zlUaIdentity.mobile, platform: zlUaIdentity.platform }; };
    for (var zlUaKey of ["brands", "mobile", "platform"]) {
      (function (key) { prop(zlUaProto, key, function () { return zlUaCopy(zlUaIdentity[key]); }); })(zlUaKey);
    }
    Object.defineProperty(zlUaProto, "toJSON", { configurable: true, enumerable: true, writable: true, value: zlNat(function () { return zlUaLow(); }, "toJSON") });
    Object.defineProperty(zlUaProto, "getHighEntropyValues", { configurable: true, enumerable: true, writable: true, value: zlNat(function (hints) {
      return Promise.resolve().then(function () {
        if (hints === null || (typeof hints !== "object" && typeof hints !== "function")) throw new TypeError("hints must be a sequence");
        var result = zlUaLow();
        for (var key of hints) {
          if (Object.prototype.hasOwnProperty.call(zlUaIdentity, key)) result[key] = zlUaCopy(zlUaIdentity[key]);
        }
        return result;
      });
    }, "getHighEntropyValues") });
  }
} catch (e) {}`;
}
