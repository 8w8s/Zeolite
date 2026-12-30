export function looksLikeHostPattern(p: string): boolean {
  return p === "<all_urls>" || p.includes("://") || p.startsWith("*.");
}

export interface HostPattern {
  scheme: string;
  host: string;
  path: string;
  all: boolean;
}

export function parseHostPattern(p: string): HostPattern | null {
  if (p === "<all_urls>") return { scheme: "*", host: "*", path: "*", all: true };
  const m = /^(\*|https?|wss?|ftp|file|moz-extension|extension):\/\/([^\/]*)(\/.*)?$/.exec(p);
  if (!m) return null;
  const scheme = m[1] ?? "*";

  const host = (m[2] ?? "").toLowerCase();
  const path = m[3] ?? "/*";

  if (host === "" && scheme !== "file") return null;
  if (scheme !== "*" && scheme !== "http" && scheme !== "https" &&
      scheme !== "ws" && scheme !== "wss" && scheme !== "ftp" &&
      scheme !== "file") {
    return null;
  }
  return { scheme, host, path, all: false };
}

const PATH_SPECIAL = /[^\w\s]/g;
const PATH_MATCH_CACHE = new Map<string, (p: string) => boolean>();
function pathMatcher(pat: string): (p: string) => boolean {
  if (pat === "*" || pat === "/*") return () => true;
  let fn = PATH_MATCH_CACHE.get(pat);
  if (fn) return fn;
  let src = "^";
  for (const c of pat) {
    if (c === "*") src += "[\\s\\S]*";
    else src += c.replace(PATH_SPECIAL, "\\$&");
  }
  const re = new RegExp(src + "$");
  fn = (p: string) => re.test(p);
  if (PATH_MATCH_CACHE.size >= 256) PATH_MATCH_CACHE.clear();
  PATH_MATCH_CACHE.set(pat, fn);
  return fn;
}

const ALL_URLS_SCHEMES: ReadonlySet<string> =
  new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);
export const WILDCARD_SCHEMES: ReadonlySet<string> =
  new Set(["http:", "https:", "ws:", "wss:"]);

export function hostPatternMatches(pat: HostPattern, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (pat.all) {
    return ALL_URLS_SCHEMES.has(u.protocol);
  }
  if (pat.scheme === "*") {
    if (!WILDCARD_SCHEMES.has(u.protocol)) return false;
  } else if (pat.scheme + ":" !== u.protocol) {
    return false;
  }

  if (pat.scheme !== "file") {
    const hostOk =
      pat.host === "*" ||
      u.hostname === pat.host ||
      (pat.host.startsWith("*.") &&
        (u.hostname === pat.host.slice(2) || u.hostname.endsWith(pat.host.slice(1))));
    if (!hostOk) return false;
  }
  return pathMatcher(pat.path)(u.pathname + u.search);
}

export function hostPatternsMatch(patterns: string[], url: string): boolean {
  for (const p of patterns) {
    const pat = parseHostPattern(p);
    if (pat && hostPatternMatches(pat, url)) return true;
  }
  return false;
}
