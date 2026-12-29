import { isEngineAsset } from "./codec";

/**
 * Re-anchor a same-origin escape onto the pane home.
 *
 * A proxied document can be served at the engine origin itself (top-site
 * mode), so a root-relative request such as `/i/api/1.1/flow/timeline.json`
 * resolves against the engine origin instead of the site the document
 * represents. The escape seam then has no realm to route to and the request
 * dies at our own origin.
 *
 * Returns the absolute dest built from the first usable base, or null when
 * nothing sane can be anchored (root hits, engine assets, the engine origin
 * itself, non-http bases).
 */
export function homeAnchorDest(
  pathname: string,
  search: string,
  bases: (string | null | undefined)[],
  engineOrigin: string,
): string | null {
  if (!pathname.startsWith("/") || pathname === "/") return null;
  if (isEngineAsset(pathname)) return null;
  const blocked = normalizeOrigin(engineOrigin);
  for (const base of bases) {
    if (!base) continue;
    let dest: URL;
    try {
      dest = new URL(pathname + search, base);
    } catch {
      continue;
    }
    if (dest.protocol !== "http:" && dest.protocol !== "https:") continue;
    if (dest.origin === blocked) continue;
    return dest.href;
  }
  return null;
}

/**
 * The Referer a pane-home document would have sent.
 *
 * Same origin as the target: the pane URL itself, minus the fragment. Cross
 * origin: the pane origin, which is what strict-origin-when-cross-origin (the
 * default policy) sends. Null when there is no pane home, it is not http(s),
 * or it is the engine origin, which must never leak upstream.
 */
export function homeReferer(
  home: string | null | undefined,
  target: string,
  engineOrigin: string,
): string | null {
  if (!home) return null;
  let h: URL;
  try {
    h = new URL(home);
  } catch {
    return null;
  }
  if (h.protocol !== "http:" && h.protocol !== "https:") return null;
  if (h.origin === normalizeOrigin(engineOrigin)) return null;
  let t: URL | null = null;
  try {
    t = new URL(target);
  } catch {
    t = null;
  }
  if (t && t.origin === h.origin) {
    if (t.pathname === h.pathname && t.search === h.search) return null;
    return h.origin + h.pathname + h.search;
  }
  return h.origin + "/";
}

let lastOriginIn = "";
let lastOriginOut = "";
function normalizeOrigin(origin: string): string {
  if (origin === lastOriginIn) return lastOriginOut;
  let out = origin;
  try {
    out = new URL(origin).origin;
  } catch {
  }
  lastOriginIn = origin;
  lastOriginOut = out;
  return out;
}
