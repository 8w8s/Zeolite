import { describe, expect, it } from "vitest";
import { applyDocView } from "../bootstrap/docview";

const ENGINE = "https://engine.host";

function realm(locationOrigin: "virtual" | "native", zl: { href: string; origin: string; hostname: string } | null) {
  const nodeProto: Record<string, unknown> = {};
  Object.defineProperty(nodeProto, "baseURI", {
    configurable: true,
    get() {
      return ENGINE + "/dir/page";
    },
  });
  const docProto: Record<string, unknown> = Object.create(nodeProto);
  Object.defineProperty(docProto, "URL", {
    configurable: true,
    get() {
      return ENGINE + "/dir/page?x=1";
    },
  });
  Object.defineProperty(docProto, "documentURI", {
    configurable: true,
    get() {
      return ENGINE + "/dir/page?x=1";
    },
  });
  Object.defineProperty(docProto, "referrer", {
    configurable: true,
    get() {
      return ENGINE + "/from";
    },
  });
  let domainSets: string[] = [];
  Object.defineProperty(docProto, "domain", {
    configurable: true,
    get() {
      return "engine.host";
    },
    set(v: string) {
      domainSets.push(v);
    },
  });
  const doc = Object.create(docProto);
  const w: Record<string, unknown> = {
    document: doc,
    location: { origin: ENGINE },
    __ZL: { locationOrigin },
    __zl: zl ?? undefined,
  };
  const read = (k: string) => (doc as Record<string, unknown>)[k];
  return { w, doc, read, sets: () => domainSets };
}

const SITE = { href: "https://site.example/dir/page?x=1", origin: "https://site.example", hostname: "site.example" };

describe("docview", () => {
  it("serves the virtual url through the Document prototype", () => {
    const r = realm("virtual", SITE);
    applyDocView(r.w);
    expect(r.read("URL")).toBe(SITE.href);
    expect(r.read("documentURI")).toBe(SITE.href);
    expect(r.read("baseURI")).toBe("https://site.example/dir/page");
    expect(r.read("referrer")).toBe("https://site.example/");
    expect(r.read("domain")).toBe("site.example");
  });

  it("ignores a self assignment of the virtual domain", () => {
    const r = realm("virtual", SITE);
    applyDocView(r.w);
    (r.doc as { domain: string }).domain = "site.example";
    (r.doc as { domain: string }).domain = "example";
    expect(r.sets()).toEqual([]);
    (r.doc as { domain: string }).domain = "other.host";
    expect(r.sets()).toEqual(["other.host"]);
  });

  it("stays native when the site is not virtual", () => {
    const r = realm("native", SITE);
    applyDocView(r.w);
    expect(r.read("URL")).toBe(ENGINE + "/dir/page?x=1");
    expect(r.read("domain")).toBe("engine.host");
  });

  it("stays native without a facade", () => {
    const r = realm("virtual", null);
    applyDocView(r.w);
    expect(r.read("URL")).toBe(ENGINE + "/dir/page?x=1");
  });

  it("installs once", () => {
    const r = realm("virtual", SITE);
    applyDocView(r.w);
    const first = r.read("URL");
    applyDocView(r.w);
    expect(r.read("URL")).toBe(first);
    expect(first).toBe(SITE.href);
  });

  it("an element in the document reports the virtual baseURI too", () => {
    const r = realm("virtual", SITE);
    const el = Object.create(Object.getPrototypeOf(Object.getPrototypeOf(r.doc)));
    el.ownerDocument = r.doc;
    const proto = Object.getPrototypeOf(Object.getPrototypeOf(r.doc));
    applyDocView(r.w);
    const g = Object.getOwnPropertyDescriptor(proto, "baseURI")!.get!;
    expect(g.call(el)).toBe("https://site.example/dir/page");
    expect(g.call(Object.create(proto))).toBe(ENGINE + "/dir/page");
  });

  it("hides the embedding iframe like a foreign-origin embed", () => {
    const r = realm("virtual", SITE);
    Object.defineProperty(r.w, "frameElement", { configurable: true, enumerable: true, get: () => ({ tagName: "IFRAME" }) });
    applyDocView(r.w);
    expect(r.w.frameElement).toBeNull();
  });
});
