import { describe, expect, it, vi } from "vitest";

vi.mock("../bootstrap/siteid", () => ({
  swc: () => ({
    postMessage: (_msg: unknown, ports?: MessagePort[]) => {
      ports?.[0]?.postMessage({ route: "/j/minted" });
    },
  }),
}));

import { applyReemit } from "../bootstrap/mint";

type Seen = { kind: string; url: string; marker: string | null };

function harness() {
  const seen: Seen[] = [];
  const w: Record<string, unknown> = {
    location: { href: "https://engine.example/", origin: "https://engine.example" },
    fetch: (input: unknown) => {
      const isReq = input instanceof Request;
      seen.push({
        kind: isReq ? "request" : typeof input,
        url: isReq ? (input as Request).url : String(input),
        marker: isReq ? (input as Request).headers.get("x-zl-i") : null,
      });
      return Promise.resolve(new Response("ok"));
    },
  };
  applyReemit(w);
  return { seen, f: w.fetch as typeof fetch };
}

describe("fetch(new Request(...)) goes through the mint (#268)", () => {
  it("mints a cross-origin Request instead of passing it straight through", async () => {
    const { seen, f } = harness();
    await f(new Request("https://target.example/path?q=1"));
    expect(seen.length).toBe(1);
    // the Request is rebuilt against the page-absolute route
    expect(seen[0].url).toBe("https://engine.example/j/minted");
    expect(seen[0].kind).toBe("request");
    expect(seen[0].marker).toBe("fetch");
  });

  it("leaves a same-origin Request untouched", async () => {
    const { seen, f } = harness();
    const req = new Request("https://engine.example/same");
    await f(req);
    expect(seen.length).toBe(1);
    expect(seen[0].url).toBe("https://engine.example/same");
    expect(seen[0].marker).toBe(null);
  });

  it("still mints a plain cross-origin URL string", async () => {
    const { seen, f } = harness();
    await f("https://target.example/other");
    expect(seen[0].url).toBe("/j/minted");
  });
});

