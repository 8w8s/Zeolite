import { describe, expect, it } from "vitest";
import { decodePath } from "../codec";
import { mapRefreshHeader } from "../headers";

const run = (v: string) => {
  const h = new Headers({ refresh: v });
  mapRefreshHeader(h, "https://site.example/dir/page");
  return h.get("refresh")!;
};
const routed = (out: string) => decodePath(out.slice(out.indexOf("url=") + 4).split("#")[0]!);

describe("Refresh header target forms", () => {
  it.each(["5; a.html", "5;a.html", "5 a.html", "5, a.html", "5; url=a.html", "5;URL = a.html"])("routes %s", (v) => {
    const out = run(v);
    expect(out.startsWith("5; url=")).toBe(true);
    expect(routed(out)).toBe("https://site.example/dir/a.html");
  });
  it("does not mistake a url= inside the target query for the url= keyword", () => {
    const out = run("0; https://other.example/go?url=x&n=1");
    expect(routed(out)).toBe("https://other.example/go?url=x&n=1");
  });
  it("keeps a fragment outside the route", () => {
    expect(run("0; url=/p#frag").endsWith("#frag")).toBe(true);
  });
  it("leaves a delay-only value and a bare url word alone", () => {
    for (const v of ["30", "5;", "5; url", "x; a.html"]) expect(run(v)).toBe(v);
  });
});
