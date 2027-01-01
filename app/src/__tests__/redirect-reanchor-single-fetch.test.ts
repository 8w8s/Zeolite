import { describe, expect, it } from "vitest";
import { secFetchHeaders } from "../origin";
import { deferredDocumentHop } from "../transit";

describe("a same-origin path hop on a document navigation is handed to the browser", () => {
  it("defers a SignIn style hop instead of paying for a second document GET", () => {
    expect(
      deferredDocumentHop(
        "navigate",
        "GET",
        "document",
        302,
        "https://accounts.google.com/ServiceLogin?hl=en&passive=true",
        "https://accounts.google.com/v3/signin/identifier?hl=en&passive=true&flowName=GlifWebSignIn",
      ),
    ).toBe(true);
  });

  it("defers a subframe document hop too, since the re-anchor block already serves those", () => {
    expect(
      deferredDocumentHop("navigate", "GET", "iframe", 301, "https://a.example/one", "https://a.example/two"),
    ).toBe(true);
  });

  it("defers permanent apex <-> www canonical redirects so relative POSTs do not inherit a stale origin", () => {
    expect(
      deferredDocumentHop("navigate", "GET", "iframe", 301, "https://perplexity.ai/", "https://www.perplexity.ai/"),
    ).toBe(true);
    expect(
      deferredDocumentHop("navigate", "GET", "document", 308, "https://www.example.com/", "https://example.com/"),
    ).toBe(true);
  });

  it("keeps every other shape inside the engine hop loop", () => {
    // subresource: the engine must keep following these
    expect(deferredDocumentHop("cors", "GET", "script", 302, "https://a.example/x.js", "https://a.example/y.js")).toBe(false);
    // cross-origin hop: no nav handle can be built for it here
    expect(deferredDocumentHop("navigate", "GET", "document", 302, "https://a.example/x", "https://b.example/y")).toBe(false);
    // same path, different query: the re-anchor block would not fire, so never defer
    expect(deferredDocumentHop("navigate", "GET", "document", 302, "https://a.example/x?a=1", "https://a.example/x?a=2")).toBe(false);
    // a body-preserving redirect on a POST must keep its body in the engine
    expect(deferredDocumentHop("navigate", "POST", "document", 307, "https://a.example/x", "https://a.example/y")).toBe(false);
    // not a redirect at all
    expect(deferredDocumentHop("navigate", "GET", "document", 200, "https://a.example/x", "https://a.example/y")).toBe(false);
    // non-web scheme
    expect(deferredDocumentHop("navigate", "GET", "document", 302, "https://a.example/x", "data:text/html,hi")).toBe(false);
  });
});

describe("sec-fetch-site is a registrable-domain comparison, not a label suffix", () => {
  const site = (initiator: string, target: string): string | undefined =>
    secFetchHeaders(initiator, target, "POST", "cors", "empty").site;

  it("sibling subdomains of one registrable domain are same-site, the way Chrome reports them", () => {
    expect(site("https://accounts.google.com/v3/signin/identifier", "https://play.google.com/log?format=json")).toBe("same-site");
    expect(site("https://www.google.com/", "https://ogads-pa.clients6.google.com/x")).toBe("same-site");
  });

  it("identical origins stay same-origin and other registrable domains stay cross-site", () => {
    expect(site("https://accounts.google.com/a", "https://accounts.google.com/b")).toBe("same-origin");
    expect(site("https://accounts.google.com/a", "https://www.gstatic.com/b.js")).toBe("cross-site");
  });

  it("multi-label public suffixes do not make unrelated sites same-site", () => {
    expect(site("https://a.example.co.uk/", "https://b.other.co.uk/")).toBe("cross-site");
    expect(site("https://a.example.co.uk/", "https://b.example.co.uk/")).toBe("same-site");
  });

  it("private-suffix hosting domains stay cross-site across tenants", () => {
    expect(site("https://alpha.github.io/", "https://beta.github.io/")).toBe("cross-site");
    expect(site("https://a.onrender.com/", "https://b.onrender.com/")).toBe("cross-site");
  });
});
