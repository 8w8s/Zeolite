import { describe, expect, it } from "vitest";
import { applyLocMirror } from "../bootstrap/locmirror";

const REAL = "https://engine.host/zl/abc/https/site.example/dir/page?x=1";

function realm(flag?: string) {
  class Location {}
  const LP = Location.prototype as Record<string, any>;
  const real = new URL(REAL);
  const keys: Array<[string, () => string]> = [
    ["href", () => real.href],
    ["origin", () => real.origin],
    ["protocol", () => real.protocol],
    ["host", () => real.host],
    ["hostname", () => real.hostname],
    ["port", () => real.port],
    ["pathname", () => real.pathname],
    ["search", () => real.search],
    ["hash", () => real.hash],
  ];
  for (const [k, get] of keys) {
    Object.defineProperty(LP, k, {
      configurable: true,
      enumerable: true,
      get,
      set(this: unknown, _v: string) {},
    });
  }
  Object.defineProperty(LP, "toString", {
    configurable: true,
    writable: true,
    value(this: unknown) {
      return real.href;
    },
  });
  const loc = Object.create(LP);
  const zl = {
    href: "https://site.example/dir/page?x=1",
    origin: "https://site.example",
    protocol: "https:",
    host: "site.example",
    hostname: "site.example",
    port: "",
    pathname: "/dir/page",
    search: "?x=1",
    hash: "",
  };
  const w: Record<string, any> = { Location, location: loc, __zl: zl };
  if (flag) w.localStorage = { getItem: () => flag };
  return { w, LP, loc, zl };
}

describe("location mirror", () => {
  it("answers a self consistent virtual url", () => {
    const r = realm();
    expect(applyLocMirror(r.w)).toBe(true);
    expect(r.loc.origin).toBe("https://site.example");
    expect(r.loc.protocol + "//" + r.loc.host).toBe(r.loc.origin);
    expect(r.loc.href).toBe("https://site.example/dir/page?x=1");
    expect(String(r.loc)).toBe("https://site.example/dir/page?x=1");
    expect(r.loc.pathname).toBe("/dir/page");
    expect(r.loc.hostname).toBe("site.example");
  });

  it("leaves setters native", () => {
    const r = realm();
    const before = Object.getOwnPropertyDescriptor(r.LP, "href")!.set;
    applyLocMirror(r.w);
    const d = Object.getOwnPropertyDescriptor(r.LP, "href")!;
    expect(d.set).toBe(before);
    expect(d.get!.name).toBe("get href");
  });

  it("does not lie about another location object", () => {
    const r = realm();
    applyLocMirror(r.w);
    const other = Object.create(r.LP);
    expect(other.href).toBe(REAL);
    expect(String(other)).toBe(REAL);
  });

  it("presents as native source", () => {
    const r = realm();
    applyLocMirror(r.w);
    const d = Object.getOwnPropertyDescriptor(r.LP, "origin")!;
    expect(String(d.get)).toContain("[native code]");
    expect(d.get!.length).toBe(0);
  });

  it("yields to the kill switch", () => {
    const r = realm("off");
    expect(applyLocMirror(r.w)).toBe(false);
    expect(r.loc.href).toBe(REAL);
  });
});
