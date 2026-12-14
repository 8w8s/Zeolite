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

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return origin;
  }
}
