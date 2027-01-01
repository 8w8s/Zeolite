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

import { installIEval, installRuntimeEvalHooks } from "../bootstrap/evalshim";
import { EVAL_SUB } from "../bootstrap/native";
import { hookSubcontext, hookVerbatimParent } from "../bootstrap/postmsg";

describe("postmsg subcontext and verbatim parent Trusted Types + noEval", () => {
  it("propagates parent noEval to child Function/eval without calling child.Function during install", () => {
    const fnSpy = vi.fn(() => () => 1);
    const evalSpy = vi.fn((code: unknown) => code);
    const parent: Record<string, unknown> = {
      __ZL: { noEval: "on" },
      __zlVO: "https://accounts.google.com",
      __zlNativePM: vi.fn(),
      __zlRG: (js: string) => js,
      location: { origin: "https://engine.host", href: "https://engine.host/v3/signin/identifier" },
    };
    Object.defineProperty(parent, EVAL_SUB, {
      value: { installIEval, installRuntimeEvalHooks, applyPerfStackShim: () => {} },
      configurable: true,
    });
    const child: Record<string, unknown> = {
      location: { origin: "https://engine.host", href: "about:blank" },
      Function: fnSpy,
      eval: evalSpy,
      trustedTypes: { createPolicy: vi.fn() },
    };
    hookSubcontext(parent, child);
    expect(fnSpy).not.toHaveBeenCalled();
    expect(() => (child.Function as (...a: unknown[]) => unknown)("return 1")).toThrow(EvalError);
    expect((child.eval as (s: string) => unknown)("1")).toBe("1");
  });

  it("uses trustedTypes policy + eval in hookVerbatimParent instead of child.Function", () => {
    const fnSpy = vi.fn(() => { throw new Error("TrustedScript required"); });
    const evalSpy = vi.fn(() => (fn: (...a: unknown[]) => void, t: unknown, a: unknown[]) => fn.apply(t, a));
    const createScript = vi.fn((x: string) => ({ __ts: x }));
    const createPolicy = vi.fn(() => ({ createScript }));
    const parent: Record<string, unknown> = { __zlNativePM: vi.fn() };
    const child: Record<string, unknown> = {
      location: { href: "https://engine.host/frame" },
      Function: fnSpy,
      eval: evalSpy,
      trustedTypes: { createPolicy },
    };
    hookVerbatimParent(parent, child, "https://engine.host");
    expect(fnSpy).not.toHaveBeenCalled();
    expect(createPolicy).toHaveBeenCalledWith("rt-m", expect.any(Object));
    expect(evalSpy).toHaveBeenCalledTimes(1);
  });

  it("never calls native child.Function under Trusted Types or noEval when probing sub-constructors", () => {
    let called = 0;
    const nativeLikeFn = function Function() {
      called++;
      throw new TypeError("This document requires 'TrustedScript' assignment.");
    };
    Object.defineProperty(nativeLikeFn, "toString", {
      value: () => "function Function() { [native code] }",
    });
    const evalSpy = vi.fn(() => [
      Object.getPrototypeOf(async function () {}),
      Object.getPrototypeOf(function* () {}),
      Object.getPrototypeOf(async function* () {}),
    ]);
    const createScript = vi.fn((x: string) => ({ __ts: x }));
    const createPolicy = vi.fn(() => ({ createScript }));
    const childNoEval: Record<string, unknown> = {
      Function: nativeLikeFn,
      eval: evalSpy,
      trustedTypes: { createPolicy },
    };
    installRuntimeEvalHooks(childNoEval, true, () => (s: string) => s, true);
    expect(called).toBe(0);
    expect(createPolicy).not.toHaveBeenCalled();

    const childTT: Record<string, unknown> = {
      Function: nativeLikeFn,
      eval: evalSpy,
      trustedTypes: { createPolicy },
    };
    installRuntimeEvalHooks(childTT, true, () => (s: string) => s, false);
    expect(called).toBe(0);
    expect(createPolicy).toHaveBeenCalledWith("rt-p", expect.any(Object));
    expect(evalSpy).toHaveBeenCalledTimes(1);
  });

  it("does not propagate parent noEval to non-blank navigated child subframes", () => {
    const fnSpy = vi.fn(() => () => 42);
    const parent: Record<string, unknown> = {
      __ZL: { noEval: "on" },
      __zlVO: "https://accounts.google.com",
      __zlNativePM: vi.fn(),
      __zlRG: (js: string) => js,
      location: { origin: "https://engine.host", href: "https://engine.host/v3/signin/identifier" },
    };
    Object.defineProperty(parent, EVAL_SUB, {
      value: { installIEval, installRuntimeEvalHooks, applyPerfStackShim: () => {} },
      configurable: true,
    });
    const child: Record<string, unknown> = {
      location: { origin: "https://engine.host", href: "https://engine.host/_/bscframe" },
      Function: fnSpy,
      eval: vi.fn((code: unknown) => code),
    };
    hookSubcontext(parent, child);
    expect(() => (child.Function as (...a: unknown[]) => unknown)("return 42")).not.toThrow();
    expect(fnSpy).toHaveBeenCalledTimes(1);
  });

  it("restores Function and avoids double-wrapping trustedTypes.createPolicy on a reused window", () => {
    const policy = { createScript: vi.fn((x: unknown) => x) };
    const createPolicySpy = vi.fn(() => policy);
    const child: Record<string, unknown> = {
      Function,
      eval,
      trustedTypes: { createPolicy: createPolicySpy },
    };
    installRuntimeEvalHooks(child, true, () => (s: string) => s, true);
    expect(() => new (child.Function as new (s: string) => () => number)("return 1+1")).toThrow(EvalError);
    expect(() => new ((child.Function as { prototype: { constructor: new (s: string) => () => number } }).prototype.constructor)("return 1+1")).toThrow(EvalError);

    installRuntimeEvalHooks(child, true, () => (s: string) => s, false);
    const fn = new (child.Function as new (s: string) => () => number)("return 1+1");
    expect(fn()).toBe(2);
    const fn2 = new ((child.Function as { prototype: { constructor: new (s: string) => () => number } }).prototype.constructor)("return 1+1");
    expect(fn2()).toBe(2);

    const wrapped = (child.trustedTypes as { createPolicy(n: string, r: unknown): { createScript(x: string): unknown } })
      .createPolicy("p", {});
    expect(createPolicySpy).toHaveBeenCalledTimes(1);
    expect(wrapped.createScript("1+1")).toBe("1+1");
    expect(policy.createScript).toHaveBeenCalledTimes(1);
  });
});
