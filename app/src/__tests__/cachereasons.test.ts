import { beforeEach, describe, expect, it } from "vitest";
import { cacheReason, cacheReasonsClear, cacheReasonsSnapshot, cacheServed } from "../cachereasons";

describe("cache refusal tally", () => {
  beforeEach(() => cacheReasonsClear());

  it("counts each reason and the hits that were served", () => {
    cacheReason("match:miss");
    cacheReason("match:miss");
    cacheReason("store:unstorable");
    cacheServed();
    expect(cacheReasonsSnapshot()).toEqual({
      served: 1,
      reasons: { "match:miss": 2, "store:unstorable": 1 },
    });
  });

  it("starts empty after a clear", () => {
    cacheReason("match:no-ttl");
    cacheServed();
    cacheReasonsClear();
    expect(cacheReasonsSnapshot()).toEqual({ served: 0, reasons: {} });
  });
});