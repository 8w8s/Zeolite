import { describe, expect, it, vi } from "vitest";

import { applyEvalShim } from "../bootstrap/evalshim";

// A Trusted Types stand-in whose methods are brand-checked the way Chrome's
// natives are: calling them with any receiver other than the policy itself
// throws "Illegal invocation", exactly like the gstatic sign-in boot does.
function makeWin() {
  const policy: Record<string, unknown> = {};
  const brand = (name: string, fn: (...a: unknown[]) => unknown) => {
    policy[name] = function (this: unknown, ...a: unknown[]) {
      if (this !== policy) throw new TypeError("Illegal invocation");
      return fn(...a);
    };
  };
  brand("createScript", (s) => `script:${String(s)}`);
  brand("createScriptURL", (s) => `url:${String(s)}`);
  brand("createHTML", (s) => `html:${String(s)}`);
  const tt = { createPolicy: vi.fn(() => policy) };
  const w: Record<string, unknown> = {
    eval: vi.fn(),
    document: { currentScript: { src: "https://engine.host/zlsw/bootstrap.js" } },
    location: { origin: "https://engine.host" },
    __zlVO: "https://accounts.google.com",
    trustedTypes: tt,
    Error,
  };
  return { w, policy };
}

describe("applyEvalShim trusted-types policy proxy (pin 353)", () => {
  it("binds policy methods to the real policy so brand checks pass", () => {
    const { w, policy } = makeWin();
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()), "off", "off", "off");
    const wrapped = (w.trustedTypes as { createPolicy(n: string, r: unknown): Record<string, unknown> })
      .createPolicy("default", {});
    expect(wrapped).not.toBe(policy);
    // The sign-in boot path: `b.createScriptURL(a)` with b = the proxy.
    expect(() => (wrapped.createScriptURL as (s: unknown) => unknown)("a.js")).not.toThrow();
    expect((wrapped.createScriptURL as (s: unknown) => unknown)("a.js")).toBe("url:a.js");
    expect((wrapped.createHTML as (s: unknown) => unknown)("p")).toBe("html:p");
    expect((wrapped.createScript as (s: unknown) => unknown)("x()")).toBe("script:x()");
  });

  it("returns a stable identity per property", () => {
    const { w } = makeWin();
    applyEvalShim(w, "virtual", "on", "off", vi.fn(() => Promise.resolve()), "off", "off", "off");
    const wrapped = (w.trustedTypes as { createPolicy(n: string, r: unknown): Record<string, unknown> })
      .createPolicy("default", {});
    expect(wrapped.createScriptURL).toBe(wrapped.createScriptURL);
    expect(wrapped.createHTML).toBe(wrapped.createHTML);
  });
});
