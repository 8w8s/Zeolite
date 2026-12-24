import { describe, expect, it } from "vitest";
import { getDomain, getPublicSuffix } from "../psl";

describe("psl", () => {
  it("resolves ICANN domains, multi-label suffixes, wildcards, and exceptions", () => {
    expect(getDomain("www.example.com")).toBe("example.com");
    expect(getPublicSuffix("www.example.com")).toBe("com");
    expect(getDomain("com")).toBeNull();
    expect(getPublicSuffix("com")).toBe("com");

    expect(getDomain("news.bbc.co.uk")).toBe("bbc.co.uk");
    expect(getPublicSuffix("co.uk")).toBe("co.uk");
    expect(getDomain("co.uk")).toBeNull();

    // Wildcard *.ck and exception !www.ck
    expect(getPublicSuffix("foo.ck")).toBe("foo.ck");
    expect(getDomain("foo.ck")).toBeNull();
    expect(getDomain("bar.foo.ck")).toBe("bar.foo.ck");
    expect(getPublicSuffix("www.ck")).toBe("ck");
    expect(getDomain("www.ck")).toBe("www.ck");

    // Wildcard *.kawasaki.jp and exception !city.kawasaki.jp
    expect(getPublicSuffix("foo.kawasaki.jp")).toBe("foo.kawasaki.jp");
    expect(getDomain("a.foo.kawasaki.jp")).toBe("a.foo.kawasaki.jp");
    expect(getPublicSuffix("city.kawasaki.jp")).toBe("kawasaki.jp");
    expect(getDomain("city.kawasaki.jp")).toBe("city.kawasaki.jp");
    expect(getDomain("a.city.kawasaki.jp")).toBe("city.kawasaki.jp");
  });

  it("handles allowPrivateDomains for hosting suffixes", () => {
    expect(getDomain("myuser.github.io", { allowPrivateDomains: false })).toBe("github.io");
    expect(getDomain("myuser.github.io", { allowPrivateDomains: true })).toBe("myuser.github.io");
    expect(getPublicSuffix("github.io", { allowPrivateDomains: true })).toBe("github.io");
    expect(getDomain("github.io", { allowPrivateDomains: true })).toBeNull();
    expect(getDomain("sub.myuser.github.io", { allowPrivateDomains: true })).toBe("myuser.github.io");
    expect(getDomain("myapp.appspot.com", { allowPrivateDomains: true })).toBe("myapp.appspot.com");
  });

  it("handles IPs, localhost, unknown TLDs, trailing dots, and full URLs", () => {
    expect(getDomain("127.0.0.1")).toBeNull();
    expect(getPublicSuffix("127.0.0.1")).toBeNull();
    expect(getDomain("localhost")).toBeNull();
    expect(getPublicSuffix("localhost")).toBe("localhost");
    expect(getDomain("foo.unknown")).toBe("foo.unknown");
    expect(getPublicSuffix("foo.unknown")).toBe("unknown");
    expect(getDomain("EXAMPLE.COM.")).toBe("example.com");
    expect(getDomain("https://sub.example.co.uk:8443/path?x=1")).toBe("example.co.uk");
    expect(getDomain("")).toBeNull();
  });
});
