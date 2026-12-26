import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseKdl } from "../kdl";
import { rulesFromNodes, ruleFor, locationPolicy } from "../siteconfig";

describe("location rewrite policy", () => {
  it("preserves legacy behavior unless configured", () => {
    expect(locationPolicy({})).toEqual({ mode: "legacy", maxBytes: 2097152 });
  });
  it("parses bounded hybrid and off controls using the owning page rule", () => {
    const rules = rulesFromNodes(parseKdl('site "example.com" { location-rewrite "hybrid" max-bytes=65536 }\nsite "private.example.com" { location-rewrite "off" }'));
    expect(locationPolicy(ruleFor(rules, "https://example.com/page"))).toEqual({ mode: "hybrid", maxBytes: 65536 });
    expect(locationPolicy(ruleFor(rules, "https://private.example.com/page")).mode).toBe("off");
    expect(locationPolicy(ruleFor(rules, "https://cdn.other/script.js")).mode).toBe("legacy");
  });
  it("rejects invalid modes and caps instead of silently enabling a policy", () => {
    for (const spec of ['"auto"', '"hybrid" max-bytes=0', '"hybrid" max-bytes=4194305', '"hybrid" max-bytes=1.5']) {
      const rules = rulesFromNodes(parseKdl('site "example.com" { location-rewrite ' + spec + ' }'));
      expect(locationPolicy(ruleFor(rules, "https://example.com")).mode).toBe("legacy");
    }
  });
  it("ships hybrid for the play2048.co class only", () => {
    const kdl = readFileSync(new URL("../../public/siteconfig.kdl", import.meta.url), "utf8");
    const rules = rulesFromNodes(parseKdl(kdl));
    expect(Object.keys(rules)).toEqual(["play2048.co", "accounts.google.com", "x.com", "creepjs.org", "poki.com", "login.live.com", "signup.live.com", "fpt.live.com", "hsprotect.net", "youtube.com", "roblox.com", "rokori.com", "px-cloud.net", "notion.so", "notion.com", "px-cdn.net", "perimeterx.net", "pxchk.net", "px-client.net", "humansecurity.com", "scalebrowser.net"]);
    expect(ruleFor(rules, "https://login.live.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://signup.live.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://signup.live.com/").literalSplit).toBe("off");
    expect(ruleFor(rules, "https://fpt.live.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://iframe.hsprotect.net/").locationOrigin).toBe("virtual");
    expect(locationPolicy(ruleFor(rules, "https://www.youtube.com/watch?v=jNQXAC9IVRw"))).toEqual({ mode: "legacy", maxBytes: 4 * 1024 * 1024 });
    expect(ruleFor(rules, "https://www.youtube.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://www.roblox.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://www.roblox.com/").perfStack).toBe("on");
    expect(ruleFor(rules, "https://scalebrowser.net/check/captcha")).toMatchObject({
      locationOrigin: "virtual",
      evalShim: "off",
      evalShimRenamer: "on",
      evalShimProxy: "off",
      evalRewrite: "on",
      perfStack: "on",
      rewriteChallenge: "on",
    });
    expect(ruleFor(rules, "https://ic.px-cloud.net/bd/sync.html").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://ic.px-cloud.net/bd/sync.html").perfStack).toBe("on");
    expect(ruleFor(rules, "https://www.rokori.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://creepjs.org/").literalRewrite).toBe("off");
    expect(ruleFor(rules, "https://www.creepjs.org/").literalRewrite).toBe("off");

    expect(ruleFor(rules, "https://x.com/").literalSplit).toBe("off");
    expect(ruleFor(rules, "https://x.com/").evalShim).toBe("off");
    expect(ruleFor(rules, "https://x.com/").evalRewrite).toBe("on");
    expect(ruleFor(rules, "https://x.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://jf.x.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://x.com/").perfStack).toBe("on");
    expect(ruleFor(rules, "https://x.com/").importMetaOrigin).toBe("virtual");
    expect(locationPolicy(ruleFor(rules, "https://play2048.co/"))).toEqual({ mode: "hybrid", maxBytes: 4 * 1024 * 1024 });
    expect(locationPolicy(ruleFor(rules, "https://www.play2048.co/game"))).toEqual({ mode: "hybrid", maxBytes: 4 * 1024 * 1024 });
    expect(locationPolicy(ruleFor(rules, "https://example.com/")).mode).toBe("legacy");

    expect(ruleFor(rules, "https://accounts.google.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://www.accounts.google.com/signin").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://play2048.co/").locationOrigin).toBeUndefined();
    expect(ruleFor(rules, "https://example.com/").locationOrigin).toBeUndefined();

    expect(ruleFor(rules, "https://accounts.google.com/").evalShim).toBe("off");
    expect(ruleFor(rules, "https://www.accounts.google.com/signin").evalShim).toBe("off");
    expect(ruleFor(rules, "https://play2048.co/").evalShim).toBeUndefined();
  });

  it("parses and rejects location-origin modes", () => {
    const rules = rulesFromNodes(parseKdl('site "a.com" { location-origin "virtual" }\nsite "b.org" { location-origin "native" }\nsite "c.io" { location-origin "bogus" }'));
    expect(ruleFor(rules, "https://a.com/").locationOrigin).toBe("virtual");
    expect(ruleFor(rules, "https://b.org/").locationOrigin).toBe("native");

    expect(ruleFor(rules, "https://c.io/").locationOrigin).toBeUndefined();
  });
});
