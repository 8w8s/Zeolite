import { describe, expect, it } from "vitest";
import { onJarChain, parseCookieDate } from "../cookies";

describe("cookie date corpus stays on the tough-cookie oracle (#26)", () => {
  it("keeps a real leap day", () => {
    expect(parseCookieDate("29 Feb 2024 00:00:00 GMT")).toBe(Date.UTC(2024, 1, 29));
  });

  it("still accepts the normal shapes", () => {
    expect(parseCookieDate("Wed, 09 Jun 2021 10:18:14 GMT")).toBe(Date.UTC(2021, 5, 9, 10, 18, 14));
  });
});

describe("jar chain after a sync throw (#26)", () => {
  it("leaves no rejected chain behind and keeps sequencing", async () => {
    const seen: unknown[] = [];
    const onRej = (e: unknown) => seen.push(e);
    process.on("unhandledRejection", onRej);
    expect(() =>
      onJarChain("zl-test-key", () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    await new Promise((r) => setTimeout(r, 30));
    process.off("unhandledRejection", onRej);
    expect(seen).toEqual([]);
    expect(onJarChain("zl-test-key", () => 7)).toBe(7);
  });
});
