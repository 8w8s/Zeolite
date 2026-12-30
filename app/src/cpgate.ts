import { isEnginePath, NAVH, queryHandleToken } from "./codec";
import { NAV } from "./nav-constants";

import { CS_ROUTE, EXT_ROUTE } from "./extensions/serve";

export const PAGE_MESSAGES: ReadonlySet<string> = new Set([
  "zl:mint",

  "zl:navRecord",

  "zl:pageError",

  "zl:shimError",
  "zl:docCookie",
  "zl:wsOpen",
  "zl:ext",
  "zl:ping",

  "zl:navLoopBypass",

  "zl:getVirtualOrigin",

  "zl:getEmbedder",

  "zl:decodeRoutes",

  "zl:guestRegister",
  "zl:guestUnregister",
  "zl:guestUpdate",
  "zl:guestMessage",

  "zl:spa404",

  "zl:cosmeticTokens",

  "zl:dlIntent",
  "zl:wantLazy",

  /* the sign-in environment probe is posted by the proxied
     document itself, so it has to clear this gate. control.ts still
     holds it to allowEnvProbe per client (four rows), so a page cannot
     flood the diagnostic ring. */
  "zl:envProbe",

  /* the rail watcher runs in the proxied document, so the probe it
     posts was being refused as host-only before it ever reached control.ts.
     The handler still holds it to allowRailNote per client. */
  "zl:railProbe",
  "zl:challengeEvent",
]);

export function senderIsProxiedPath(pathname: string, search?: string): boolean {
  return (
    isEnginePath(pathname) ||
    pathname.startsWith(NAVH) ||
    pathname.startsWith(NAV) ||
    pathname.startsWith(EXT_ROUTE) ||
    pathname.startsWith(CS_ROUTE) ||

    (search !== undefined && queryHandleToken(search) !== null)
  );
}

const HOST_PATHS = new Set([
  "/",
  "/index.html",
  "/devtools.html",

  "/zlsw-register",

  "/guest-host.html",

  "/zlsw/devtools.html",
]);

export function senderIsHostPage(url: string, origin: string): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.origin !== origin) return false;

  if (queryHandleToken(u.search) !== null) return false;
  return HOST_PATHS.has(u.pathname);
}

const proxiedClients = new Set<string>();

export function markProxiedClient(id: string | undefined | null): void {
  if (typeof id === "string" && id !== "") {
    if (proxiedClients.has(id)) proxiedClients.delete(id);
    else if (proxiedClients.size >= 2048) {
      const first = proxiedClients.values().next().value;
      if (first !== undefined) proxiedClients.delete(first);
    }
    proxiedClients.add(id);
  }
}

export function isProxiedClientId(id: string | undefined | null): boolean {
  if (typeof id !== "string" || !proxiedClients.has(id)) return false;
  proxiedClients.delete(id);
  proxiedClients.add(id);
  return true;
}
