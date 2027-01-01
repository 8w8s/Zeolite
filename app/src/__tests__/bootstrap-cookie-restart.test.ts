import { afterEach, describe, expect, it, vi } from "vitest";
import { applyCookie } from "../bootstrap/cookie";

type PortLike = { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(d: unknown): void };

function makeCtl(log: unknown[]) {
  return {
    postMessage(_msg: unknown, transfer?: unknown[]) {
      const p = transfer?.[0] as PortLike | undefined;
      if (p) p.onmessage = (ev) => log.push(ev.data);
    },
  };
}

const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");

afterEach(() => {
  if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("document.cookie port after a service worker restart", () => {
  it("re-arms on the new controller instead of posting to the dead port", async () => {
    const logA: unknown[] = [];
    const logB: unknown[] = [];
    const sw = { controller: makeCtl(logA) };
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: sw },
      configurable: true,
      writable: true,
    });
    const doc: Record<string, unknown> = {};
    applyCookie("site-token", doc as unknown as Document);

    sw.controller = makeCtl(logB);
    doc.cookie = "a=1";
    await tick();
    expect(logB).toEqual([{ set: "a=1" }]);
    expect(logA).toEqual([{ set: undefined }]);
  });

  it("keeps writing on the same port while the controller is stable", async () => {
    const logA: unknown[] = [];
    const sw = { controller: makeCtl(logA) };
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: sw },
      configurable: true,
      writable: true,
    });
    const doc: Record<string, unknown> = {};
    applyCookie("site-token", doc as unknown as Document);
    doc.cookie = "a=1";
    doc.cookie = "b=2";
    await tick();
    expect(logA).toEqual([{ set: undefined }, { set: "a=1" }, { set: "b=2" }]);
  });
});


describe("document.cookie initial jar read", () => {
  it("loads an existing jar through a synchronous port at a frozen clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    class SyncChannel {
      port1: PortLike;
      port2: PortLike;
      constructor() {
        const p1 = {} as PortLike;
        const p2 = {} as PortLike;
        p1.onmessage = null;
        p2.onmessage = null;
        p1.postMessage = (d) => p2.onmessage?.({ data: d });
        p2.postMessage = (d) => p1.onmessage?.({ data: d });
        this.port1 = p1;
        this.port2 = p2;
      }
    }
    vi.stubGlobal("MessageChannel", SyncChannel);
    const sw = {
      controller: {
        postMessage(_msg: unknown, transfer?: unknown[]) {
          const worker = transfer?.[0] as PortLike | undefined;
          if (worker) {
            worker.onmessage = () => worker.postMessage({ cookie: "existing=1" });
          }
        },
      },
    };
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: sw },
      configurable: true,
      writable: true,
    });
    const doc: Record<string, unknown> = {};
    applyCookie("site-token", doc as unknown as Document);
    expect(doc.cookie).toBe("existing=1");
  });
});
