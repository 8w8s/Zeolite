import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64uEncode, encodeDest, encodeDestLegacy, setRouteKey, setScheme } from "../codec";
import { refererValue } from "../origin";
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

