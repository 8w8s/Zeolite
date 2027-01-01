import { decodeClientUrl, recoverPath, unwrapDest } from "./codec";
import { clientHintsForUa, formatUaBrands, truthFullVersion, type UaIdentity } from "./useragent";
import { getDomain } from "./psl";

interface VirtualOriginHeaders {
  origin?: string;

  secFetchSite?: "same-origin" | "same-site" | "cross-site";
}

// "same-site" is a registrable-domain (eTLD+1) comparison, not a label
// suffix match, so sibling subdomains are same-site. tldts owns the public
// suffix list (same source the cookie jar uses); the private-domain flag keeps
// github.io-style hosting per-user.
function registrableDomain(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  return getDomain(h, { allowPrivateDomains: true }) ?? h;
}

export function undotHost(h: string): string {
  return h.endsWith(".") ? h.slice(0, -1) : h;
}

export function originOf(dest: string): string | null {
  try {
    return new URL(dest).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function hostOf(dest: string): string | null {
  try {
    return new URL(dest).hostname || null;
  } catch {
    return null;
  }
}

function sameSite(a: string, b: string): boolean {
  const ra = registrableDomain(a);
  return ra !== "" && ra === registrableDomain(b);
}

function engineOriginOf(): string {
  try {
    const g = globalThis as unknown as { location?: { origin?: string } };
    const o = g.location && g.location.origin;
    return typeof o === "string" ? o : "";
  } catch {
    return "";
  }
}

export function virtualOriginHeaders(
  initiator: string | null | undefined,
  target: string,
  method: string,
  mode: string,
  engineOrigin: string = engineOriginOf(),
): VirtualOriginHeaders {
  if (!initiator) return {};
  let ti: URL;
  let ii: URL;
  try {
    ti = new URL(target);
    ii = new URL(initiator);
  } catch {
    return {};
  }
  if ((ti.protocol !== "https:" && ti.protocol !== "http:") || (ii.protocol !== "https:" && ii.protocol !== "http:")) {
    return {};
  }

  let voOrigin = ii.origin;
  let voHost = ii.hostname;
  if (engineOrigin !== "" && ii.origin === engineOrigin) {
    const dec = unwrapDest(decodeClientUrl(ii) ?? recoverPath(ii.pathname) ?? "");
    let du: URL | null = null;
    try {
      du = dec !== "" ? new URL(dec) : null;
    } catch {
      du = null;
    }
    if (du !== null && (du.protocol === "https:" || du.protocol === "http:")) {
      voOrigin = du.origin;
      voHost = du.hostname;
    } else {
      voOrigin = ti.origin;
      voHost = ti.hostname;
    }
  }
  const out: VirtualOriginHeaders = {};

  const sendOrigin = (method !== "GET" && method !== "HEAD") || mode === "cors";
  if (sendOrigin) out.origin = voOrigin;
  out.secFetchSite =
    voOrigin === ti.origin
      ? "same-origin"
      : sameSite(voHost, ti.hostname)
        ? "same-site"
        : "cross-site";
  return out;
}


/**
 * Referer for a request to `target` started by the page at `initiator`.
 *
 * Chrome default policy is strict-origin-when-cross-origin: the full URL
 * same-origin, the bare origin cross-origin, and nothing on a secure to
 * insecure downgrade. Anything we cannot parse keeps the caller value.
 */
export function refererValue(
  initiator: string | null | undefined,
  target: string,
  sameOriginValue: string,
  engineOrigin: string = engineOriginOf(),
): string | null {
  if (!initiator) return sameOriginValue;
  let ii: URL;
  let ti: URL;
  try {
    ii = new URL(initiator);
    ti = new URL(target);
  } catch {
    return sameOriginValue;
  }
  if ((ii.protocol !== "https:" && ii.protocol !== "http:") || (ti.protocol !== "https:" && ti.protocol !== "http:")) {
    return sameOriginValue;
  }
  if (engineOrigin !== "" && ii.origin === engineOrigin) return sameOriginValue;
  if (ii.origin === ti.origin) return sameOriginValue;
  if (ii.protocol === "https:" && ti.protocol === "http:") return null;
  return ii.origin + "/";
}

export function senderVirtualOrigin(
  clientUrl: string | null | undefined,
  engineOrigin: string,
): string | null {
  if (!clientUrl) return null;
  let cu: URL;
  try {
    cu = new URL(clientUrl, engineOrigin);
  } catch {
    return null;
  }
  if (cu.origin !== engineOrigin) return null;

  const raw = decodeClientUrl(cu) ?? recoverPath(cu.pathname);
  if (!raw) return null;
  const dest = unwrapDest(raw);
  let du: URL;
  try {
    du = new URL(dest);
  } catch {
    return null;
  }
  if (du.protocol !== "https:" && du.protocol !== "http:") return null;
  return du.origin;
}

/**
 * Referer under the request's own policy. The browser sees every proxied request as same-origin
 * to the engine, so it trims nothing for `same-origin`, `origin-when-cross-origin`,
 * `no-referrer-when-downgrade` or `unsafe-url`; the real target decides here.
 */
export function refererForPolicy(
  policy: string | null | undefined,
  initiator: string | null | undefined,
  target: string,
  full: string,
  engineOrigin: string = engineOriginOf(),
): string | null {
  if (!policy || policy === "strict-origin-when-cross-origin") return refererValue(initiator, target, full, engineOrigin);
  if (policy === "no-referrer") return null;
  if (policy === "unsafe-url") return full;
  let ii: URL;
  let ti: URL;
  try {
    ii = new URL(initiator ?? "");
    ti = new URL(target);
  } catch {
    return full;
  }
  if ((ii.protocol !== "https:" && ii.protocol !== "http:") || (ti.protocol !== "https:" && ti.protocol !== "http:")) return full;
  if (engineOrigin !== "" && ii.origin === engineOrigin) return full;
  const same = ii.origin === ti.origin;
  const downgrade = ii.protocol === "https:" && ti.protocol === "http:";
  switch (policy) {
    case "same-origin":
      return same ? full : null;
    case "origin":
      return ii.origin + "/";
    case "strict-origin":
      return downgrade ? null : ii.origin + "/";
    case "origin-when-cross-origin":
      return same ? full : ii.origin + "/";
    case "no-referrer-when-downgrade":
      return downgrade ? null : full;
    default:
      return refererValue(initiator, target, full, engineOrigin);
  }
}

export function virtualRefererFallback(initiator: string | null | undefined): string | null {
  if (!initiator) return null;
  let ii: URL;
  try {
    ii = new URL(initiator);
  } catch {
    return null;
  }
  if (ii.protocol !== "https:" && ii.protocol !== "http:") return null;
  return ii.origin + "/";
}

interface SecFetchHeaderSet {
  site?: "same-origin" | "same-site" | "cross-site" | "none";
  mode?: string;
  dest?: string;
  user?: "?1";
  upgradeInsecureRequests?: true;
}

// the BotGuard sentinel frame path. Kept local (not imported from pageload) so
// this module keeps the module graph it had before the fix.
const SENTINEL_FRAME_PATH = "/_/bscframe";

function isGoogleHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "google.com" || h.endsWith(".google.com") || h === "youtube.com" || h.endsWith(".youtube.com") || h === "gstatic.com" || h.endsWith(".gstatic.com");
}

function isSentinelFrameDoc(dest: string): boolean {
  try {
    const u = new URL(dest);
    return u.pathname === SENTINEL_FRAME_PATH && isGoogleHost(u.hostname);
  } catch {
    return false;
  }
}

export function secFetchHeaders(
  initiator: string | null | undefined,
  target: string,
  method: string,
  mode: string,
  destination: string,
  mainSurface = false,
  precomputedVo?: VirtualOriginHeaders,
): SecFetchHeaderSet {
  const vo = precomputedVo ?? virtualOriginHeaders(initiator, target, method, mode);
  const dest = destination ? destination.toLowerCase() : "empty";
  if (mode === "navigate") {

    if (!vo.secFetchSite) {
      // the BotGuard sentinel frame. Its parent is the sign-in page, which
      // sends referrer-policy: no-referrer, so the frame navigation reaches here with
      // no initiator. Stamping the top-level set (site none, dest document,
      // Sec-Fetch-User ?1) claims a user-typed tab load that never happened; Chrome
      // sends dest iframe, site same-origin and no Sec-Fetch-User for this nav.
      // mainSurface keeps the top-level claim: that path is not the main surface.
      let isCrossSiteCheck = false; try { const tu = new URL(target); isCrossSiteCheck = tu.pathname === "/accounts/CheckConnection" && isGoogleHost(tu.hostname); } catch {} if ((isSentinelFrameDoc(target) || isCrossSiteCheck) && (dest === "iframe" || !mainSurface)) {
        return {
          site: isSentinelFrameDoc(target) ? "same-origin" : "cross-site",
          mode: "navigate",
          dest: dest === "frame" ? "frame" : "iframe",
          upgradeInsecureRequests: true,
        };
      }
      return {
        site: "none",
        mode: "navigate",
        dest: "document",
        user: "?1",
        upgradeInsecureRequests: true,
      };
    }

    if (mainSurface) {
      return {
        site: vo.secFetchSite,
        mode: "navigate",
        dest: "document",
        upgradeInsecureRequests: true,
      };
    }

    return {
      site: vo.secFetchSite,
      mode: "navigate",
      dest: dest === "empty" ? "document" : dest,
      upgradeInsecureRequests: true,
    };
  }

  return { site: vo.secFetchSite, mode, dest };
}

export const PROXY_INJECTED_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-server",
  "x-forwarded-cluster",
  "x-real-ip",
];

function runtimeFullVersionHint(): string | null {
  try {
    const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
    return truthFullVersion(ua);
  } catch {
    return null;
  }
}

function formFactorsValue(list: string[] | undefined): string | undefined {
  if (list === undefined) return undefined;
  return list.map((x) => JSON.stringify(x)).join(", ");
}

function chUaHeaderValues(data: UaIdentity): Record<string, string | undefined> {
  return {
    "sec-ch-ua": formatUaBrands(data.brands),
    "sec-ch-ua-mobile": data.mobile ? "?1" : "?0",
    "sec-ch-ua-platform": data.platform ? JSON.stringify(data.platform) : undefined,
    "sec-ch-ua-full-version": data.uaFullVersion === undefined ? undefined : JSON.stringify(data.uaFullVersion),
    "sec-ch-ua-full-version-list": data.fullVersionList ? formatUaBrands(data.fullVersionList) : undefined,
    "sec-ch-ua-arch": data.architecture === undefined ? undefined : JSON.stringify(data.architecture),
    "sec-ch-ua-bitness": data.bitness === undefined ? undefined : JSON.stringify(data.bitness),
    "sec-ch-ua-platform-version": data.platformVersion === undefined ? undefined : JSON.stringify(data.platformVersion),
    "sec-ch-ua-model": data.model === undefined ? undefined : JSON.stringify(data.model),
    "sec-ch-ua-wow64": data.wow64 === undefined ? undefined : data.wow64 ? "?1" : "?0",
    "sec-ch-ua-form-factors": formFactorsValue(data.formFactors),
  };
}

const LOW_ENTROPY_CH_UA = new Set(["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"]);

export function applyChUa(headers: Headers, userAgent: string, preserveNativeHighEntropy = false): void {

  if (preserveNativeHighEntropy) return;
  const requested = new Set<string>();
  for (const key of [...headers.keys()]) {
    if (key.startsWith("sec-ch-ua")) {
      requested.add(key); headers.delete(key);
    }
  }
  const data = clientHintsForUa(userAgent, runtimeFullVersionHint());
  if (!data) return;

  const values = chUaHeaderValues(data);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && (requested.has(key) || LOW_ENTROPY_CH_UA.has(key))) headers.set(key, value);
  }
}

const ACCEPT_CH_HOST_CAP = 512;
const acceptChHosts = new Map<string, Set<string>>();
let acceptChDbP: Promise<IDBDatabase> | null = null;
let acceptChSaveTimer: ReturnType<typeof setTimeout> | null = null;

function openAcceptChDb(): Promise<IDBDatabase> {
  if (acceptChDbP) return acceptChDbP;
  acceptChDbP = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open("zl-accept-ch", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("k")) req.result.createObjectStore("k");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { acceptChDbP = null; reject(req.error); };
    } catch (err) {
      acceptChDbP = null;
      reject(err);
    }
  });
  return acceptChDbP;
}

function scheduleAcceptChPersist(): void {
  if (typeof indexedDB === "undefined" || acceptChSaveTimer !== null) return;
  acceptChSaveTimer = setTimeout(() => {
    acceptChSaveTimer = null;
    const entries: Array<[string, string[]]> = [];
    for (const [host, set] of acceptChHosts) entries.push([host, [...set]]);
    void openAcceptChDb()
      .then((d) => {
        const tx = d.transaction("k", "readwrite");
        tx.objectStore("k").put(entries, "hosts");
      })
      .catch(() => {});
  }, 250);
}

export async function acceptChHydrate(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const d = await openAcceptChDb();
    const entries = await new Promise<unknown>((resolve) => {
      const tx = d.transaction("k", "readonly");
      const req = tx.objectStore("k").get("hosts");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    });
    if (!Array.isArray(entries)) return;
    for (const item of entries) {
      if (!Array.isArray(item) || typeof item[0] !== "string" || !Array.isArray(item[1])) continue;
      let hints = acceptChHosts.get(item[0]);
      if (!hints) {
        if (acceptChHosts.size >= ACCEPT_CH_HOST_CAP) break;
        hints = new Set<string>();
        acceptChHosts.set(item[0], hints);
      }
      for (const h of item[1]) {
        if (typeof h === "string" && h.startsWith("sec-ch-ua")) hints.add(h);
      }
    }
  } catch {}
}

export function noteUpstreamAcceptCh(dest: string, headers: Headers): void {
  const acceptCh = headers.get("accept-ch");
  if (!acceptCh) return;
  const host = hostOf(dest);
  if (!host) return;
  let hints = acceptChHosts.get(host);
  if (!hints) {
    if (acceptChHosts.size >= ACCEPT_CH_HOST_CAP) {
      const oldest = acceptChHosts.keys().next().value;
      if (oldest !== undefined) acceptChHosts.delete(oldest);
    }
    hints = new Set<string>();
    acceptChHosts.set(host, hints);
  }
  let changed = false;
  for (const name of acceptCh.split(",")) {
    const n = name.trim().toLowerCase();
    if (n.startsWith("sec-ch-ua") && !hints.has(n)) {
      hints.add(n);
      changed = true;
    }
  }
  if (changed) scheduleAcceptChPersist();
}

export function acceptChHintsFor(dest: string): string[] {
  if (acceptChHosts.size === 0) return [];
  const host = hostOf(dest);
  if (!host) return [];
  const exact = acceptChHosts.get(host);
  if (exact) return [...exact];
  for (const [site, hints] of acceptChHosts) {
    if (host.endsWith("." + site)) return [...hints];
  }
  return [];
}

export function applyGlifFlowHeader(headers: Headers, target: string): void {
  if (!target.includes("accounts.google.com")) return;
  try {
    const u = new URL(target);
    if (u.host === "accounts.google.com" && u.pathname.includes("/data/batchexecute") && !headers.has("x-goog-ext-278367001-jspb")) {
      headers.set("x-goog-ext-278367001-jspb", '["GlifWebSignIn"]');
    }
  } catch {}
}

const CH_UA_DATA_KEY: Record<string, string> = {
  "sec-ch-ua": "brands",
  "sec-ch-ua-mobile": "mobile",
  "sec-ch-ua-platform": "platform",
  "sec-ch-ua-arch": "architecture",
  "sec-ch-ua-bitness": "bitness",
  "sec-ch-ua-full-version": "uaFullVersion",
  "sec-ch-ua-full-version-list": "fullVersionList",
  "sec-ch-ua-model": "model",
  "sec-ch-ua-platform-version": "platformVersion",
  "sec-ch-ua-wow64": "wow64",
  "sec-ch-ua-form-factors": "formFactors",
};

function physicalChValue(header: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (header === "sec-ch-ua" || header === "sec-ch-ua-full-version-list") {
    return Array.isArray(value) ? formatUaBrands(value as { brand: string; version: string }[]) : undefined;
  }
  if (header === "sec-ch-ua-mobile" || header === "sec-ch-ua-wow64") return value ? "?1" : "?0";

  if (header === "sec-ch-ua-form-factors" && Array.isArray(value)) {
    return value.map((x) => JSON.stringify(String(x))).join(", ");
  }
  return JSON.stringify(value);
}

type HighEntropyReader = (hints: string[]) => Promise<Record<string, unknown>>;

let nativeHighEntropyCache: Promise<Record<string, unknown>> | null = null;
const ALL_HIGH_ENTROPY_KEYS = [...new Set(Object.values(CH_UA_DATA_KEY))];

function nativeHighEntropyReader(): HighEntropyReader | null {
  try {
    const uad = (globalThis as { navigator?: { userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>> } } }).navigator?.userAgentData;
    if (uad && typeof uad.getHighEntropyValues === "function") {
      return () => {
        if (!nativeHighEntropyCache) {
          nativeHighEntropyCache = uad.getHighEntropyValues!(ALL_HIGH_ENTROPY_KEYS).catch(() => {
            nativeHighEntropyCache = null;
            return {};
          });
        }
        return nativeHighEntropyCache;
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function applyAcceptedChUa(
  headers: Headers,
  target: string,
  wireUa: string,
  nativeIdentity: boolean,
  reader?: HighEntropyReader,
): Promise<void> {
  const hints = acceptChHintsFor(target);
  if (!hints.length) return;
  const missing = hints.filter((h) => !headers.has(h));
  if (!missing.length) return;
  if (nativeIdentity) {
    const read = reader ?? nativeHighEntropyReader();
    if (read) {
      try {
        const keys = [...new Set(missing.map((h) => CH_UA_DATA_KEY[h]).filter((k) => k !== undefined))];
        const values = await read(keys);
        for (const header of missing) {
          const key = CH_UA_DATA_KEY[header];
          if (!key) continue;
          const value = physicalChValue(header, values[key]);
          if (value !== undefined) headers.set(header, value);
        }
        return;
      } catch {

      }
    }
  }

  const data = clientHintsForUa(wireUa, runtimeFullVersionHint());
  if (!data) return;
  const values = chUaHeaderValues(data);
  for (const header of missing) {
    const value = values[header];
    if (value !== undefined) headers.set(header, value);
  }
}

const CHROME_NAV_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";

export function navigationAccept(userAgent: string): string | null {
  const m = /(?:Chrome|Chromium)\/(\d+)/.exec(userAgent);
  if (!m) return null;
  const major = parseInt(m[1], 10);
  if (!Number.isFinite(major)) return null;
  return major >= 155
    ? CHROME_NAV_ACCEPT.replace("image/avif", "image/jxl,image/avif")
    : CHROME_NAV_ACCEPT;
}

export const DEFAULT_LANGUAGES = ["en-US", "en"];

/* native identity (no profile): the wire must agree with what page JS reads */
export function nativeLanguages(): readonly string[] {
  const langs = typeof navigator !== "undefined" ? navigator.languages : undefined;
  if (langs && langs.length > 0) return langs;
  const lang = typeof navigator !== "undefined" ? navigator.language : "";
  return lang ? [lang] : DEFAULT_LANGUAGES;
}

export function acceptLanguageValue(languages: readonly string[]): string {
  // Never substitute host navigator.languages into upstream Accept-Language.
  return languages
    .map((l, i) => (i === 0 ? l : l + ";q=" + Math.max(0.1, 1 - 0.1 * i).toFixed(1)))
    .join(",");
}
