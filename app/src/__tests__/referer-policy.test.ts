import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64uEncode, encodeDest, encodeDestLegacy, setRouteKey, setScheme } from "../codec";
import { refererForPolicy, refererValue } from "../origin";
import { forwardedHeaders } from "../request";

const ENGINE = "https://content.example.com";
const KEY = b64uEncode(new Uint8Array(16).map((_, i) => i));

beforeEach(() => {
  setScheme("/j/");
  setRouteKey(KEY);
});

afterEach(() => {
  setRouteKey(null);
  vi.unstubAllGlobals();
});

describe("refererValue follows Chrome strict-origin-when-cross-origin", () => {
  const PAGE = "https://page.example/a?b=1";

  it("keeps the full URL on a same-origin request", () => {
    expect(refererValue(PAGE, "https://page.example/api", PAGE)).toBe(PAGE);
  });

  it("sends the bare origin to another site", () => {
    expect(refererValue(PAGE, "https://cdn.example/x.js", PAGE)).toBe("https://page.example/");
  });

  it("sends the bare origin to a same-site sibling", () => {
    expect(refererValue(PAGE, "https://www.page.example/x.js", PAGE)).toBe("https://page.example/");
  });

  it("treats another scheme on the same host as cross-origin", () => {
    expect(refererValue("https://page.example/a", "https://page.example:8443/x", "https://page.example/a")).toBe(
      "https://page.example/",
    );
  });

  it("omits the referer on a secure to insecure downgrade", () => {
    expect(refererValue(PAGE, "http://page.example/x", PAGE)).toBe(null);
  });

  it("keeps the caller value when there is no initiator", () => {
    expect(refererValue(undefined, "https://cdn.example/x.js", PAGE)).toBe(PAGE);
  });

  it("keeps the caller value for an unparseable initiator", () => {
    expect(refererValue("not a url", "https://cdn.example/x.js", PAGE)).toBe(PAGE);
  });

  it("keeps the caller value when the initiator is the engine itself", () => {
    vi.stubGlobal("location", { origin: ENGINE });
    expect(refererValue(ENGINE, "https://cdn.example/x.js", PAGE)).toBe(PAGE);
  });
});

describe("forwardedHeaders applies the policy to the decoded referrer", () => {
  it("narrows a page referrer on a cross-site subresource", () => {
    vi.stubGlobal("self", { location: { origin: ENGINE } });
    const page = "https://page.example/mail?code=1";
    const req = new Request(ENGINE + "/j/AAAA", { referrer: ENGINE + encodeDestLegacy(page) });
    const out = forwardedHeaders(req, "https://cdn.example/x.js", page);
    expect(out.get("referer")).toBe("https://page.example/");
  });

  it("keeps the full virtual URL on a same-origin request", () => {
    vi.stubGlobal("self", { location: { origin: ENGINE } });
    const page = "https://page.example/mail?code=1";
    const req = new Request(ENGINE + "/j/AAAA", { referrer: ENGINE + encodeDestLegacy(page) });
    const out = forwardedHeaders(req, "https://page.example/api", page);
    expect(out.get("referer")).toBe(page);
  });
});

describe("a split route referrer keeps its visible tail (#signin referer parity)", () => {
  it("sends the full page URL to a same-origin target", () => {
    vi.stubGlobal("self", { location: { origin: ENGINE } });
    const page =
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fwww.google.com%2F";
    const originToken = encodeDest("https://accounts.google.com").slice("/j/".length);
    const referrer =
      ENGINE + "/j/" + originToken + "/v3/signin/identifier?continue=https%3A%2F%2Fwww.google.com%2F";
    const req = new Request(ENGINE + "/j/AAAA", { referrer });
    const out = forwardedHeaders(
      req,
      "https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute",
      page,
    );
    expect(out.get("referer")).toBe(page);
  });

  it("still narrows to the origin on another site", () => {
    vi.stubGlobal("self", { location: { origin: ENGINE } });
    const page =
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fwww.google.com%2F";
    const originToken = encodeDest("https://accounts.google.com").slice("/j/".length);
    const referrer =
      ENGINE + "/j/" + originToken + "/v3/signin/identifier?continue=https%3A%2F%2Fwww.google.com%2F";
    const req = new Request(ENGINE + "/j/AAAA", { referrer });
    const out = forwardedHeaders(req, "https://www.gstatic.com/x.js", page);
    expect(out.get("referer")).toBe("https://accounts.google.com/");
  });
});


describe("refererForPolicy honors the request's own Referrer-Policy", () => {
  const PAGE = "https://page.example/a?b=1";
  const same = "https://page.example/api";
  const cross = "https://cdn.example/x.js";
  const down = "http://cdn.example/x.js";
  const f = (policy: string, target: string) => refererForPolicy(policy, PAGE, target, PAGE);

  it("empty and default policy match refererValue", () => {
    expect(refererForPolicy("", PAGE, cross, PAGE)).toBe("https://page.example/");
    expect(refererForPolicy(undefined, PAGE, same, PAGE)).toBe(PAGE);
    expect(f("strict-origin-when-cross-origin", down)).toBeNull();
  });

  it("no-referrer sends nothing", () => {
    expect(f("no-referrer", same)).toBeNull();
  });

  it("unsafe-url sends the full URL everywhere", () => {
    expect(f("unsafe-url", cross)).toBe(PAGE);
    expect(f("unsafe-url", down)).toBe(PAGE);
  });

  it("same-origin sends nothing cross-origin", () => {
    expect(f("same-origin", same)).toBe(PAGE);
    expect(f("same-origin", cross)).toBeNull();
  });

  it("origin always sends the bare origin, strict-origin drops it on downgrade", () => {
    expect(f("origin", same)).toBe("https://page.example/");
    expect(f("origin", down)).toBe("https://page.example/");
    expect(f("strict-origin", cross)).toBe("https://page.example/");
    expect(f("strict-origin", down)).toBeNull();
  });

  it("origin-when-cross-origin keeps the full URL same-origin only", () => {
    expect(f("origin-when-cross-origin", same)).toBe(PAGE);
    expect(f("origin-when-cross-origin", cross)).toBe("https://page.example/");
  });

  it("no-referrer-when-downgrade sends the full URL unless downgrading", () => {
    expect(f("no-referrer-when-downgrade", cross)).toBe(PAGE);
    expect(f("no-referrer-when-downgrade", down)).toBeNull();
  });
});

describe("forwardedHeaders iframe fallback when bare engine-origin referrer omits route", () => {
  const origSelf = (globalThis as Record<string, unknown>).self;
  beforeEach(() => {
    (globalThis as Record<string, unknown>).self = { location: new URL("https://engine.local/") };
  });
  afterEach(() => {
    if (origSelf === undefined) delete (globalThis as Record<string, unknown>).self;
    else (globalThis as Record<string, unknown>).self = origSelf;
  });
  const mkNav = (policy: ReferrerPolicy, referrer: string) => {
    const req = new Request("https://engine.local/x", { referrerPolicy: policy });
    Object.defineProperty(req, "referrer", { value: referrer });
    Object.defineProperty(req, "destination", { value: "iframe" });
    Object.defineProperty(req, "mode", { value: "navigate" });
    return req;
  };

  it("restores same-origin Referer for /_/bscframe when initiator and paneHome are absent", () => {
    const req = mkNav("origin", "https://engine.local/");
    const out = forwardedHeaders(req, "https://accounts.google.com/_/bscframe", undefined, false, null);
    expect(out.get("referer")).toBe("https://accounts.google.com/");
  });

  it("restores parent origin Referer from pmpo for CheckConnection", () => {
    const req = mkNav("strict-origin-when-cross-origin", "https://engine.local/");
    const target = "https://accounts.youtube.com/accounts/CheckConnection?pmpo=https%3A%2F%2Faccounts.google.com&v=123";
    const out = forwardedHeaders(req, target, undefined, false, null);
    expect(out.get("referer")).toBe("https://accounts.google.com/");
  });

  it("respects no-referrer on both /_/bscframe and CheckConnection", () => {
    const req = mkNav("no-referrer", "https://engine.local/");
    expect(forwardedHeaders(req, "https://accounts.google.com/_/bscframe", undefined, false, null).get("referer")).toBeNull();
    expect(forwardedHeaders(req, "https://accounts.youtube.com/accounts/CheckConnection?pmpo=https%3A%2F%2Faccounts.google.com", undefined, false, null).get("referer")).toBeNull();
  });
});
