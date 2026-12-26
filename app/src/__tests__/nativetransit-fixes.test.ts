import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transportMock = vi.hoisted(() => ({
  handler: null as null | ((url: string, init: any) => Promise<Response>),
}));

vi.mock("../transport", () => ({
  currentEngine: () => "libcurl",
  wispTransport: {
    ready: async () => {},
    fetch: async (url: string, init: any) => {
      if (!transportMock.handler) throw new Error("unexpected upstream fetch: " + url);
      return transportMock.handler(url, init);
    },
  },
}));

import { handleFetch } from "../request";
import { cookiesResetForTests } from "../cookies";
import { memoClear } from "../memo";
import { encodeDestLegacy } from "../codec";
import { planResponseTransit, type TransitDecision } from "../transit";

const ORIGIN = "https://zl.test";
const POLICY_KDL = `rule "gapi-native" priority=10 {
  match host="apis.google.com"
  types "script"
  route "native"
}`;

const mkEvent = (routeUrl: string, destination: string, method = "GET", mode: RequestMode = "cors") => {
  const armed: Promise<Response>[] = [];
  const ev = {
    request: {
      url: routeUrl,
      method,
      mode,
      destination,
      credentials: "same-origin",
      referrer: "",
      body: method === "POST" ? new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("a=1")); c.close(); } }) : null,
      headers: new Headers(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    clientId: "c-nt-1",
    resultingClientId: "c-nt-1",
    respondWith: (p: Promise<Response>) => void armed.push(p),
    waitUntil: () => {},
  } as unknown as FetchEvent;
  return { ev, armed };
};

describe("NativeTransit regressions", () => {
  const puts: Response[] = [];

  beforeEach(() => {
    memoClear();
    cookiesResetForTests();
    transportMock.handler = null;
    puts.length = 0;
    vi.stubGlobal("self", {
      location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
      registration: { scope: ORIGIN + "/" },
      clients: { get: async () => null },
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (u.endsWith("/policy.kdl")) return new Response(POLICY_KDL, { status: 200 });
      if (u.endsWith("/rules.kdl") || u.endsWith("/siteconfig.kdl")) return new Response("", { status: 200 });
      return new Response("", { status: 404 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("planResponseTransit handles uppercase Script dest and verbatimChallenge opt", () => {
    const base: TransitDecision = { mode: "NativeTransit", reason: "NON_DOCUMENT_RESOURCE" };
    const p1 = planResponseTransit(base, "application/javascript", "Script", "https://apis.google.com/js/api.js", { id: "gapi-native", route: "native" });
    expect(p1.decision).toEqual({ mode: "NativeTransit", reason: "POLICY_NATIVE", ruleId: "gapi-native" });

    const p2 = planResponseTransit(base, "application/javascript", "script", "https://site.example/ch.js", null, undefined, false, { verbatimChallenge: true });
    expect(p2.decision).toEqual({ mode: "NativeTransit", reason: "CHALLENGE_SUBRESOURCE_NATIVE" });
  });

  it("cache-hit POLICY_NATIVE script is served verbatim without rewriting", async () => {
    const gapiUrl = "https://apis.google.com/js/client.js";
    const rawJs = 'import x from "./sub.js"; var h = location.href;';
    vi.stubGlobal("caches", {
      open: async (name: string) => ({
        match: async (req: Request | string) => {
          const ru = typeof req === "string" ? req : req?.url ?? "";
          if (name === "zeolite-jar-profile-v1" || ru.endsWith(".kdl")) return undefined;
          return new Response(rawJs, {
                headers: {
                  "content-type": "application/javascript",
                  "cache-control": "max-age=600",
                  "x-zl-cached-at": String(Date.now()),
                },
              });
        },
        put: async (_req: Request, resp: Response) => void puts.push(resp),
        delete: async () => true,
        keys: async () => [] as Request[],
      }),
    });

    const routeUrl = ORIGIN + encodeDestLegacy(gapiUrl);
    const { ev, armed } = mkEvent(routeUrl, "script");
    handleFetch(ev);
    expect(armed).toHaveLength(1);
    const resp = await armed[0];
    const body = await resp.text();
    expect(body).toBe(rawJs);
  });

  it("POST Cloudflare challenge gets firewall and cZone relabeling", async () => {
    const targetUrl = "https://protected.example/login";
    const chalHtml = "<!doctype html><html><head></head><body><script>window._cf_chl_opt={cZone:'protected.example'};</script></body></html>";
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async () => undefined,
        put: async () => {},
        delete: async () => true,
        keys: async () => [] as Request[],
      }),
    });
    transportMock.handler = async () =>
      new Response(chalHtml, {
        status: 403,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cf-mitigated": "challenge",
          "cf-ray": "abc123-SJC",
        },
      });

    const routeUrl = ORIGIN + encodeDestLegacy(targetUrl);
    const { ev, armed } = mkEvent(routeUrl, "document", "POST", "navigate");
    handleFetch(ev);
    expect(armed).toHaveLength(1);
    const resp = await armed[0];
    const body = await resp.text();
    expect(body).toContain("__zlVerbatim");
    expect(body).toContain("cZone:location.hostname");
  });
});
