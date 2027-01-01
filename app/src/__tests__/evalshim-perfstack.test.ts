import { describe, expect, it, vi } from "vitest";

import { applyEvalShim } from "../bootstrap/evalshim";
import { applyPerfStackShim } from "../bootstrap/perfstack";

function makeWin(perfStack?: "on") {
  const w: Record<string, unknown> = {
    eval: vi.fn(),
    document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    location: { origin: "https://engine.host" },
    __zlVO: "https://accounts.google.com",
    performance: { getEntries: () => [{ name: "https://engine.host/x-web/assets/abc.js" }] },
    Error,
  };
  if (perfStack) w.__ZL = { site: "t", vpath: "/", perfStack };
  return w;
}

describe("applyEvalShim perf-stack arm", () => {
  it("installs the perf/stack seam when the init mark is on", () => {
    const w = makeWin("on");
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on", "off", "off");
    expect(w.__zlPerfStack).toBe(true);
    const perf = w.performance as { getEntries(): Array<{ name: string }> };
    expect(perf.getEntries()[0].name).toBe("https://accounts.google.com/x-web/assets/abc.js");
  });

  it("leaves performance native when the mark is absent or the site is not virtual-origin", () => {
    const w = makeWin();
    applyEvalShim(w, "virtual", "off", "off", vi.fn(() => Promise.resolve()), "on", "off", "off");
    expect(w.__zlPerfStack).toBeUndefined();
    const w2 = makeWin("on");
    applyEvalShim(w2, "native", "off", "off", vi.fn(() => Promise.resolve()), "on", "off", "off");
    expect(w2.__zlPerfStack).toBeUndefined();
  });

  it("strips nested eval at bootstrap frames, decodes __zl_nav__ before '),', and drops standalone engine frames", () => {
    class FakeError {
      name = "Error";
      message = "p";
      get stack(): string {
        return "";
      }
    }
    const fakeNav = "https://www.gstatic.com/_/mss/boq-identity/app.js";
    const encodedNav = Buffer.from(fakeNav, "utf8").toString("base64url");
    const rawStack = [
      "Error: p",
      "    at eval (eval at s (https://engine.test/bootstrap.js:1:2092), <anonymous>:1:2)",
      "    at foo (eval at x (https://engine.test/bootstrap-eval.js:1:42), <anonymous>:5:10)",
      `    at eval (eval at b (https://engine.test/__zl_nav__/${encodedNav}:10:20), <anonymous>:1:2)`,
      "    at s (https://engine.test/bootstrap.js:1:2092)",
    ].join("\n");
    Object.defineProperty(FakeError.prototype, "stack", {
      configurable: true,
      enumerable: false,
      get: () => rawStack,
    });
    const w: Record<string, unknown> = {
      location: { origin: "https://engine.test" },
      __zlVO: "https://accounts.google.com",
      Error: FakeError,
    };
    applyPerfStackShim(w);
    const out = new FakeError().stack;
    expect(out).toBe([
      "Error: p",
      "    at eval (<anonymous>:1:2)",
      "    at foo (<anonymous>:5:10)",
      `    at eval (eval at b (${fakeNav}:10:20), <anonymous>:1:2)`,
    ].join("\n"));
  });
});
