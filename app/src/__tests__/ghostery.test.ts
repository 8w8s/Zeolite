import { describe, expect, it, vi } from "vitest";

vi.mock("../adblockwasm", () => ({
  initAdblockWasm: async () => ({
    WasmAdblock: class {
      constructor(_listsJson: string) {}
      check_network(url: string): string | null {
        if (!url.includes("cdn.other.example")) return null;
        return JSON.stringify({
          matched: true,
          exception: false,
          redirect: "data:application/javascript;base64," + btoa("/* blocked */"),
        });
      }
      cosmetic(): string { return "{}"; }
      hidden_css(): string { return ""; }
      input_rules(): number { return 1200; }
      canary_blocks(): boolean { return true; }
    },
  }),
}));

const cap = vi.hoisted(() => ({
  inits: [] as unknown[],
}));

import { applyRules, compileRules } from "../rules";
import { streamAlive, streamDone } from "../streams-alive";
import {
  configureGhostery,
  ghosteryBlock,
  ghosteryListFetcher,
  ghosteryLoadInProgress,
} from "../ghostery";

const LIST_URL =
  "https://raw.githubusercontent.com/ghostery/adblocker/master/packages/adblocker/assets/ads.json";

async function prime(): Promise<void> {
  configureGhostery((input, init) => {
    cap.inits.push(init);
    return Promise.resolve(new Response("ok", { status: 200 }));
  });

  streamAlive("https://page.example/doc.html");
  streamDone("https://page.example/doc.html");
  ghosteryBlock(LIST_URL, "script");

  await new Promise<void>((r) => setTimeout(r, 300));
  const pending = ghosteryLoadInProgress();
  if (pending) await pending;
}

describe("ghostery list fetch guard", () => {
  it("reaches only Ghostery's asset directory, GET only, manual redirects", async () => {
    await prime();
    const f = ghosteryListFetcher();
    await expect(f("https://evil.example/lists.txt", {})).rejects.toThrow(TypeError);
    await expect(f(LIST_URL, { method: "POST" })).rejects.toThrow(TypeError);
    const resp = await f(LIST_URL, { method: "GET" });
    expect(resp.ok).toBe(true);
    expect(cap.inits.at(-1)).toMatchObject({ method: "GET", redirect: "manual" });
  });
});

describe("applyRules + Ghostery integration", () => {
  it("a network match blocks with the redirect; local allow and block win", async () => {
    await prime();
    const orig = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        "allow \"ads.example\"" + String.fromCharCode(10) + "block \"tracker.example\"",
        { status: 200 },
      )) as typeof fetch;
    try {
      const r = compileRules({ allow: [{ host: "ads.example" }], block: [{ host: "tracker.example" }] });
      const gh = applyRules(r, "https://cdn.other.example/ad.js", "script");
      expect(gh.action).toBe("block");
      expect(gh.matched).toBe("Ghostery: cdn.other.example");
      expect(gh.ghosteryRedirect).toEqual({
        body: "/* blocked */",
        contentType: "application/javascript",
      });
      const allow = applyRules(r, "https://ads.example/x.js", "script");
      expect(allow.action).toBe("allow");
      expect(allow.ghosteryRedirect).toBeUndefined();
      const local = applyRules(r, "https://tracker.example/x.js", "script");
      expect(local.action).toBe("block");
      expect(local.matched).toBe("tracker.example");
      expect(local.ghosteryRedirect).toBeUndefined();
    } finally {
      globalThis.fetch = orig;
    }
  });
});
