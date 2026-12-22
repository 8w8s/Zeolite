import { describe, expect, it } from "vitest";
import { applyPerfStackShim } from "../bootstrap/perfstack";
import { b64uEncode, encodeDest, setRouteKey, setScheme } from "../codec";

class FakeError {}

function site(file: string, fn: string, line: number, col: number) {
  return {
    getFileName: () => file,
    getFunctionName: () => fn,
    getLineNumber: () => line,
    getColumnNumber: () => col,
    toString: () => fn + " (" + file + ":" + line + ":" + col + ")",
  };
}

function harness() {
  const w: Record<string, unknown> = {
    location: { origin: "https://engine.example", href: "https://engine.example/" },
    Error: FakeError,
  };
  w.__zlVO = "https://site.example";
  applyPerfStackShim(w);
  return (FakeError as unknown as { prepareStackTrace: (e: unknown, s: unknown[]) => string })
    .prepareStackTrace;
}

describe("error stacks never leak engine routes (#269)", () => {
  it("drops engine-internal frames from a prepared stack", () => {
    const prep = harness();
    const out = prep(new FakeError(), [
      site("https://engine.example/sw.js", "handle", 10, 2),
      site("https://site.example/app.js", "run", 3, 4),
    ]);
    expect(out).not.toContain("engine.example");
    expect(out).toContain("https://site.example/app.js:3:4");
  });

  it("decodes a route path in the file name back to its destination", () => {
    setScheme("/j/");
    setRouteKey(b64uEncode(new Uint8Array(16).map((_, i) => i + 1)));
    const route = encodeDest("https://target.example/page");
    const prep = harness();
    const out = prep(new FakeError(), [site("https://engine.example" + route, "go", 1, 1)]);
    expect(out).not.toContain(route);
    expect(out).toContain("https://target.example/page:1:1");
  });

  it("strips undecodable keyed /zl/<token> prefix when route keys are absent in page realm", () => {
    const prep = harness();
    const out = prep(new FakeError(), [
      site(
        "https://engine.example/zl/AfqO85q9f5FEhmS1J7GX1Ebade3sQ31VrJxQwAj85wb0Bculznk/0099-Sentry.js",
        "r",
        6,
        101552,
      ),
    ]);
    expect(out).not.toContain("engine.example");
    expect(out).not.toContain("/zl/");
    expect(out).toContain("https://site.example/0099-Sentry.js:6:101552");
  });
});
