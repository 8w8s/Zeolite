import { afterEach, describe, expect, it, vi } from "vitest";
import { withJarChain } from "../cookies";
import { replayableInit } from "../request";

describe("core bug regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sets content-length when unannounced stream is buffered in replayableInit", async () => {
    const chunk = new Uint8Array(64).fill(7);
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(chunk);
        ctrl.close();
      },
    });
    const headers = new Headers();
    const out = await replayableInit(
      { method: "POST", headers, body: stream },
      { relayPossible: true, hopReplay: true, spoolAuthorized: false },
    );
    expect(out.headers.get("content-length")).toBe("64");
  });

  it("serializes per-origin withJarChain calls in order", async () => {
    const order: string[] = [];
    const p1 = withJarChain("https://core-bugs-a.example", async () => {
      await new Promise((r) => setTimeout(r, 15));
      order.push("first");
    });
    const p2 = withJarChain("https://core-bugs-a.example", () => {
      order.push("second");
    });
    await Promise.all([p1, p2]);
    expect(order).toEqual(["first", "second"]);
  });
});
