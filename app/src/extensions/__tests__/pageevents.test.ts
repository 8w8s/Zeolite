import { describe, expect, it } from "vitest";
import {
  attachPageEvents,
  closePageEvents,
  pageEventNames,
  subscribePageEvent,
} from "../pageevents";

type L = (...a: unknown[]) => void;

function evt() {
  const ls = new Set<L>();
  return {
    addListener: (l: L) => ls.add(l),
    removeListener: (l: L) => ls.delete(l),
    hasListener: (l: L) => ls.has(l),
    fire: (...a: unknown[]) => {
      for (const l of [...ls]) l(...a);
    },
    count: () => ls.size,
  };
}

describe("extension page events", () => {
  it("delivers a subscribed engine event to the page channel", () => {
    const onUpdated = evt();
    const browser = { tabs: { onUpdated } };
    const got: unknown[] = [];
    attachPageEvents("c1", { postMessage: (v) => got.push(v) });
    expect(subscribePageEvent(browser, "c1", "tabs.onUpdated")).toBe(true);
    onUpdated.fire(7, { status: "complete" }, { id: 7, url: "https://a.test/" });
    expect(got).toEqual([
      { ev: "tabs.onUpdated", args: [7, { status: "complete" }, { id: 7, url: "https://a.test/" }] },
    ]);
  });

  it("refuses names that are calls, unknown namespaces, or too deep", () => {
    const browser = { tabs: { query: () => Promise.resolve([]), onUpdated: evt() } };
    attachPageEvents("c2", { postMessage: () => undefined });
    expect(subscribePageEvent(browser, "c2", "tabs.query")).toBe(false);
    expect(subscribePageEvent(browser, "c2", "nope.onUpdated")).toBe(false);
    expect(subscribePageEvent(browser, "c2", "tabs.onUpdated.evil")).toBe(false);
    expect(subscribePageEvent(browser, "c2", "tabs.onUpdated on")).toBe(false);
    expect(subscribePageEvent(browser, "c2", 7)).toBe(false);
    expect(pageEventNames("c2")).toEqual([]);
  });

  it("subscribes once per name and detaches every listener on close", () => {
    const onMessage = evt();
    const browser = { runtime: { onMessage } };
    attachPageEvents("c3", { postMessage: () => undefined });
    expect(subscribePageEvent(browser, "c3", "runtime.onMessage")).toBe(true);
    expect(subscribePageEvent(browser, "c3", "runtime.onMessage")).toBe(true);
    expect(onMessage.count()).toBe(1);
    expect(pageEventNames("c3")).toEqual(["runtime.onMessage"]);
    closePageEvents("c3");
    expect(onMessage.count()).toBe(0);
    expect(pageEventNames("c3")).toEqual([]);
  });

  it("drops the oldest page when more pages than the cap ask for events", () => {
    const browser = { runtime: { onMessage: evt() } };
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      attachPageEvents(id, { postMessage: () => undefined });
      subscribePageEvent(browser, id, "runtime.onMessage");
    }
    expect(pageEventNames("p1")).toEqual([]);
    expect(pageEventNames("p5")).toEqual(["runtime.onMessage"]);
  });
});
