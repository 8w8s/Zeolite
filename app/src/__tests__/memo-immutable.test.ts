import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoClear, memoMatch, memoRemember } from "../memo";

const HASHED = "https://cdn.example/_app/chunks/a3f19bc2.js";
const HASHED_FONT = "https://cdn.example/fonts/inter-4f2a91cc.woff2";
const PLAIN = "https://cdn.example/_app/app.js";
const IMM = { "cache-control": "public, max-age=31536000, immutable" };

const mkReq = (url: string, destination = "script") =>
  ({
    url,
    method: "GET",
    mode: "cors",
    destination,
    credentials: "same-origin",
    referrer: "",
    body: null,
    headers: new Headers(),
  }) as unknown as Request;

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("memo immutable tier", () => {
  beforeEach(() => {
    memoClear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("keeps a content-hashed immutable script past the old window", async () => {
    memoRemember(mkReq(HASHED), new Response("const A=1;", { headers: IMM }), "c-1");
    await flush();
    vi.advanceTimersByTime(31_000);
    const hit = memoMatch(mkReq(HASHED), "c-1");
    expect(hit).not.toBeNull();
    expect(await hit!.text()).toBe("const A=1;");
  });

  it("still ends at its own cap", async () => {
    memoRemember(mkReq(HASHED), new Response("const A=1;", { headers: IMM }), "c-1");
    await flush();
    vi.advanceTimersByTime(30 * 60_000 + 1);
    expect(memoMatch(mkReq(HASHED), "c-1")).toBeNull();
  });

  it("lets a shorter max-age shorten it", async () => {
    memoRemember(
      mkReq(HASHED),
      new Response("x", { headers: { "cache-control": "immutable, max-age=60" } }),
      "c-1",
    );
    await flush();
    vi.advanceTimersByTime(61_000);
    expect(memoMatch(mkReq(HASHED), "c-1")).toBeNull();
  });

  it("leaves an unhashed name on the thirty second window", async () => {
    memoRemember(mkReq(PLAIN), new Response("x", { headers: IMM }), "c-1");
    await flush();
    vi.advanceTimersByTime(31_000);
    expect(memoMatch(mkReq(PLAIN), "c-1")).toBeNull();
  });

  it("refuses no-store even when hashed and immutable", async () => {
    memoRemember(
      mkReq(HASHED),
      new Response("x", { headers: { "cache-control": "no-store, immutable" } }),
      "c-1",
    );
    await flush();
    expect(memoMatch(mkReq(HASHED), "c-1")).toBeNull();
  });

  it("memoizes a hashed font", async () => {
    memoRemember(mkReq(HASHED_FONT, "font"), new Response("woff2bytes", { headers: IMM }), "c-1");
    await flush();
    vi.advanceTimersByTime(31_000);
    expect(memoMatch(mkReq(HASHED_FONT, "font"), "c-1")).not.toBeNull();
  });

  it("checks the decoded target URL for content-hashed immutable proxy routes", async () => {
    const proxied = "https://proxy.example/p/opaque-token";
    memoRemember(mkReq(proxied), new Response("const B=2;", { headers: IMM }), "c-1", HASHED);
    await flush();
    vi.advanceTimersByTime(31_000);
    expect(memoMatch(mkReq(proxied), "c-1")).not.toBeNull();
  });

  it("matches Vite-hashed immutable chunks across different proxy routes via canonical targetUrl", async () => {
    const upstream = "https://pplx-next-static-public.perplexity.ai/_spa/assets/ShareAccessRow__v3-DaUD4KN_.js";
    const route1 = "https://proxy.example/j/tok/_spa/assets/ShareAccessRow__v3-DaUD4KN_.js";
    const route2 = "https://proxy.example/_spa/assets/ShareAccessRow__v3-DaUD4KN_.js";
    memoRemember(mkReq(route1), new Response("export const x=1;", { headers: IMM }), "c-1", upstream);
    await flush();
    vi.advanceTimersByTime(31_000);
    expect(memoMatch(mkReq(route2), "c-1", "", upstream)).not.toBeNull();
  });
});