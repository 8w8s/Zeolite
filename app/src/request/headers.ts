/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope;

import {
  b64uDecode,
  decodeLegacyRoute,
  decodeNavHandlePath,
  decodePath,
  decodeQueryHandle,
  isWorkerDestination,
  NAVH,
  queryHandleToken,
  recoverPath,
} from "../codec";
import { NAV } from "../nav-constants";
import { enginePrecache } from "../engine-precache";
import { DIAG } from "../diag";
import {
  nativeLanguages,
  PROXY_INJECTED_HEADERS,
  acceptLanguageValue,
  navigationAccept,
  refererForPolicy,
  secFetchHeaders,
  virtualOriginHeaders,
  virtualRefererFallback,
} from "../origin";
import { acceptEncodingValue } from "../transport-body";
import { getFpProfile } from "../swstate";
import { homeReferer } from "../homeanchor";
import { rewriteRequiredDest } from "../transit";
import { mergeRouteSearch } from "./nav-helpers";

export function needsScriptBodyMask(dest: string, destination: string, contentType: string): boolean {
  if (dest !== "script" && !isWorkerDestination(destination)) return false;
  return contentType.includes("text/html") || contentType.includes("text/css");
}

let hookBodies: Map<string, Promise<string>> | null = null;

export function hookAssetBody(path: string): Promise<string> {
  if (!hookBodies) hookBodies = new Map();
  const hit = hookBodies.get(path);
  if (hit) return hit;
  // Hooks live beside the worker, not at origin root.
  const url = path.startsWith("/hooks/")
    ? new URL(path.slice(1), self.location.href)
    : new URL(path, self.registration.scope);
  const request = new Request(url);
  const p = (enginePrecache.fetch(request) ?? fetch(request))
    .then((r) => (r.ok ? r.text() : ""))
    .catch(() => "");
  hookBodies.set(path, p);
  return p;
}

export function injectHookPath(
  rule: { inject?: string[] },
  target: string,
  req: { method: string; destination?: string },
): string | null {
  if (req.method !== "GET") return null;
  // the tag lands on the site origin, so answer it here
  if (req.destination !== "script") return null;
  const inject = rule.inject;
  if (!inject || inject.length === 0) return null;
  let path: string;
  try {
    path = new URL(target).pathname;
  } catch {
    return null;
  }
  return inject.includes(path) ? path : null;
}

export function maskedScriptResponse(status: number, contentType: string): Response {
  return new Response(
    "/* upstream " + status + " " + (contentType.split(";")[0] || "non-JS") + " */",
    {
      status,
      headers: { "content-type": "application/javascript; charset=utf-8" },
    },
  );
}

let maskedScriptResponses = 0;
export function maskedScriptCount(): number {
  return maskedScriptResponses;
}

export function recordMaskedScript(requested: string, referrer: string, route: string): void {
  maskedScriptResponses++;
  DIAG.emit({
    category: "REWRITE",
    severity: "warning",
    message: "masked non-JS body served to a script destination (wrong-URL class; every one counted)",
    url: requested,
    technicalReason: "referrer=" + referrer + " resolved-route=" + route,
  });
}

export function stripCrossOriginHopHeaders(
  sendHeaders: Headers,
  injectedKeys: Iterable<string>,
  nextUrl: string,
  policy?: string,
  initiator?: string,
): void {
  const ref = sendHeaders.get("referer");
  if (ref) {
    const kept = refererForPolicy(policy, initiator ?? ref, nextUrl, ref);
    if (kept) sendHeaders.set("referer", kept);
    else sendHeaders.delete("referer");
  }
  for (const k of injectedKeys) sendHeaders.delete(k);
}

export function referrerTarget(referrer: string | null | undefined): { target: string; query: boolean; search: string } | null {
  if (!referrer) return null;
  let refU: URL;
  try {
    refU = new URL(referrer, self.location.origin);
  } catch {
    return null;
  }

  // A split route puts the destination origin in the keyed token and keeps the
  // visible path after it. decodePath decodes the token alone and hands back an
  // origin-only URL, which then became the Referer for every request the page
  // made. recoverPath rebuilds origin plus visible tail, so a same-origin
  // request carries the full page URL the way Chrome sends it.
  let ref = recoverPath(refU.pathname) ?? decodePath(refU.pathname);
  let query = false;

  if (!ref && refU.pathname.startsWith(NAV + "/")) {
    const mbytes = b64uDecode(refU.pathname.slice(NAV.length + 1).split(/[?#]/)[0]);
    if (mbytes) {
      try {
        const d = new TextDecoder("utf-8", { fatal: true }).decode(mbytes);
        if (/^https?:\/\//.test(d)) ref = d;
      } catch {
      }
    }
  }

  if (!ref && refU.pathname.startsWith(NAVH + "/")) {
    ref = decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1));
    if (ref === null) ref = decodeNavHandlePath(refU.pathname.slice(NAVH.length + 1), { expired: true });
  }

  if (!ref && queryHandleToken(refU.search) !== null) {
    ref = decodeQueryHandle(refU)?.destination ?? null;
    query = ref !== null;
    if (ref === null) {
      ref = decodeQueryHandle(refU, { expired: true })?.destination ?? null;
      query = ref !== null;
    }
  }

  if (!ref) ref = decodeLegacyRoute(refU.pathname);

  return ref ? { target: ref, query, search: refU.search } : null;
}

const BASE_SKIP_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "http2-settings",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "referer",
  "origin",
  "cookie",
  "x-zl-i",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-user",
  "upgrade-insecure-requests",
  "sec-fetch-storage-access",
  ...PROXY_INJECTED_HEADERS,
]);

export function forwardedHeaders(req: Request, target: string, initiator?: string, mainSurface = false, paneHome?: string | null): Headers {
  const out = new Headers();

  const connHeader = req.headers.get("connection");
  const skip = connHeader ? new Set(BASE_SKIP_HEADERS) : BASE_SKIP_HEADERS;
  if (connHeader) {
    for (const tok of connHeader.split(",")) {
      const name = tok.trim().toLowerCase();
      if (name) skip.add(name);
    }
  }
  for (const [k, v] of req.headers) {
    if (!skip.has(k.toLowerCase())) out.set(k, v);
  }
  const vo = virtualOriginHeaders(initiator, target, req.method, req.mode);
  if (vo.origin) out.set("origin", vo.origin);
  const sf = secFetchHeaders(initiator, target, req.method, req.mode, req.destination, mainSurface, vo);
  const crossOrNone = sf.site === "cross-site" || sf.site === "none";
  let omittedReferrer: string | null = null;
  if (req.referrer) {
    const r = referrerTarget(req.referrer);
    if (r) {
      const sameOriginValue = r.query ? r.target : mergeRouteSearch(r.target, r.search);
      const referer = refererForPolicy(req.referrerPolicy, initiator, target, sameOriginValue);
      if (referer) out.set("referer", referer);
    }
    else {
      const refererFallback = virtualRefererFallback(initiator);
      if (refererFallback) {
        let sameOriginValue = refererFallback;
        try {
          const refU = new URL(req.referrer, self.location.origin);
          if (
            refU.origin === self.location.origin &&
            !refU.pathname.startsWith(NAV + "/") &&
            !refU.pathname.startsWith(NAVH + "/") &&
            queryHandleToken(refU.search) === null
          ) {
            sameOriginValue = new URL(refU.pathname + refU.search, refererFallback).href;
          }
        } catch {
        }
        const referer = refererForPolicy(req.referrerPolicy, initiator, target, sameOriginValue);
        if (referer) out.set("referer", referer);
      }
      else {
        const homeRefererValue = crossOrNone || (req.mode === "navigate" && req.destination === "document" && !initiator)
          ? null
          : homeReferer(paneHome, target, self.location.origin);
        const appliedHomeReferer = homeRefererValue ? refererForPolicy(req.referrerPolicy, initiator, target, homeRefererValue) : null;
        if (appliedHomeReferer) {
          out.set("referer", appliedHomeReferer);
          DIAG.emit({
            category: "TRANSPORT",
            severity: "info",
            message: "engine-route referrer did not decode; the pane home supplied the Referer",
            technicalReason: "referrer=" + req.referrer + " home=" + homeRefererValue,
            url: target,
          });
        } else {
          try {
            const refU = new URL(req.referrer, self.location.origin);
            if (refU.origin === self.location.origin && (refU.pathname !== "/" || refU.search !== "")) {
              omittedReferrer = req.referrer;
            }
          } catch {
            omittedReferrer = req.referrer;
          }
        }
      }
    }
  }
  if (!out.has("referer") && req.referrerPolicy !== "no-referrer" && (req.destination === "iframe" || req.destination === "frame")) {
    let fb = virtualRefererFallback(initiator) ?? (crossOrNone ? null : homeReferer(paneHome, target, self.location.origin));
    if (!fb) {
      try {
        const tu = new URL(target);
        if (tu.pathname === "/accounts/CheckConnection") {
          const pmpo = tu.searchParams.get("pmpo");
          if (pmpo && /^https?:\/\//i.test(pmpo)) fb = new URL(pmpo).origin + "/";
        } else if (sf.site === "same-origin" && req.referrer) {
          fb = tu.origin + "/";
        }
      } catch {
      }
    }
    const ref = fb ? refererForPolicy(req.referrerPolicy, initiator, target, fb) : null;
    if (ref) out.set("referer", ref);
  }
  if (omittedReferrer && !out.has("referer")) {
    DIAG.emit({
      category: "TRANSPORT",
      severity: "warning",
      message: "engine-route referrer did not decode; Referer omitted",
      url: omittedReferrer,
    });
  }
  if (sf.site) out.set("sec-fetch-site", sf.site);
  if (sf.mode) out.set("sec-fetch-mode", sf.mode);
  if (sf.dest) out.set("sec-fetch-dest", sf.dest);
  if (sf.user) out.set("sec-fetch-user", sf.user);
  if (sf.upgradeInsecureRequests) out.set("upgrade-insecure-requests", "1");

  if (rewriteRequiredDest(req.destination) || !out.has("accept-encoding")) out.set("accept-encoding", acceptEncodingValue());
  if (!out.has("priority")) {
    if (req.mode === "navigate") out.set("priority", "u=0, i");
    else if (req.mode === "cors") out.set("priority", "u=1, i");
  }

  const profile = getFpProfile();
  if (profile) out.set("accept-language", acceptLanguageValue(profile.languages));
  else if (!out.has("accept-language"))
    out.set("accept-language", acceptLanguageValue(nativeLanguages()));
  if (profile && profile.matchUserAgent !== false) {
    out.set("user-agent", profile.userAgent);

    if (req.mode === "navigate") {
      const navAccept = navigationAccept(profile.userAgent);
      if (navAccept) out.set("accept", navAccept);
    }

  }
  const effectiveUa =
    (profile && profile.matchUserAgent !== false ? profile.userAgent : null) ??
    out.get("user-agent") ??
    ((globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "");
  const personaMajor = /(?:Chrome|Chromium)\/(\d+)/.exec(effectiveUa);
  if (
    req.mode !== "navigate" &&
    req.credentials === "include" &&
    out.get("sec-fetch-site") === "cross-site" &&
    personaMajor &&
    parseInt(personaMajor[1], 10) >= 133
  ) {
    out.set("sec-fetch-storage-access", "none");
  }
  return out;
}
