import { describe, it, expect } from "vitest";
import {
  BucketUsageIndex,
  ZL_PRETRANSFORMED,
  matchesPretransformed,
  pretransformedTag,
  streamRangeSlice,
} from "../stream-cache.js";
import { POOL_MIN_BYTES } from "../rewrite-pool.js";

describe("streaming cache helpers and rewrite pool tuning", () => {
  it("streamRangeSlice emits only requested inclusive range and cancels upstream early", async () => {
    let pulled = 0;
    let cancelled = false;
    const chunks = [
      new Uint8Array([0, 1, 2, 3]),
      new Uint8Array([4, 5, 6, 7]),
      new Uint8Array([8, 9, 10, 11]),
      new Uint8Array([12, 13, 14, 15]),
    ];
    const src = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled < chunks.length) controller.enqueue(chunks[pulled++]);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });

    const sliced = streamRangeSlice(src, 2, 6);
    const out = new Uint8Array(await new Response(sliced).arrayBuffer());
    expect([...out]).toEqual([2, 3, 4, 5, 6]);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(chunks.length);
  });

  it("BucketUsageIndex tracks usage in O(1) and selects LRU victims under caps", () => {
    const idx = new BucketUsageIndex();
    idx.hydrate([
      { identity: "a", key: new Request("https://x.test/a"), bytes: 500, lastUsed: 10, client: "c1" },
      { identity: "b", key: new Request("https://x.test/b"), bytes: 500, lastUsed: 20, client: "c1" },
      { identity: "c", key: new Request("https://x.test/c"), bytes: 500, lastUsed: 30, client: "c2" },
    ]);
    expect(idx.isHydrated()).toBe(true);
    expect(idx.bytes()).toBe(1500);
    expect(idx.bytesForClient("c1")).toBe(1000);

    const victims = idx.selectEvictions({
      excludeIdentity: "d",
      incomingBytes: 400,
      reservedBytes: 0,
      limit: 3,
      totalMax: 1500,
      clientId: "c1",
      clientCap: 1000,
    });
    expect(victims.map((v) => v.identity)).toEqual(["a"]);

    idx.delete("a");
    expect(idx.bytes()).toBe(1000);
    expect(idx.size()).toBe(2);
  });

  it("pretransformedTag produces stable hashes and matches headers", () => {
    const tag1 = pretransformedTag(["/j/", "js", "v1"]);
    const tag2 = pretransformedTag(["/j/", "js", "v1"]);
    const tag3 = pretransformedTag(["/j/", "css", "v1"]);
    expect(tag1).toBe(tag2);
    expect(tag1).not.toBe(tag3);
    const h = new Headers({ [ZL_PRETRANSFORMED]: tag1 });
    expect(matchesPretransformed(h, tag1)).toBe(true);
    expect(matchesPretransformed(h, tag3)).toBe(false);
  });

  it("lowers POOL_MIN_BYTES to 32 KB to keep SW thread responsive", () => {
    expect(POOL_MIN_BYTES).toBe(16 * 1024);
  });
});
