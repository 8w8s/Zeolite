import { afterEach, describe, expect, it } from "vitest";
import { applyCookieStore } from "../bootstrap/cookiestore";

type Msg = { cs?: { op?: string; rid?: number } };
type PortLike = { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(d: unknown): void };

function makeCtl(sent: string[]) {
  return {
    postMessage(_msg: unknown, transfer?: unknown[]) {
      const p = transfer?.[0] as PortLike | undefined;
      if (!p) return;
      p.onmessage = (ev) => {
        const m = ev.data as Msg;
        sent.push(String(m.cs?.op));
        p.postMessage({
          rid: m.cs?.rid,
          ok: true,
          items: [{ name: "a", value: "1", path: "/", secure: false, sameSite: "lax", expires: 0 }],
        });
      };
    },
  };
}

const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");

afterEach(() => {
  if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
});

describe("CookieStore facade after a service worker restart (#16)", () => {
  it("sends on the new controller instead of hanging on the dead port", async () => {
    const sentA: string[] = [];
    const sentB: string[] = [];
    const sw = { controller: makeCtl(sentA) };
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: sw },
      configurable: true,
      writable: true,
    });
    const api = applyCookieStore("site-token", {}) as Record<string, any>;
    expect(api).not.toBeNull();

    sw.controller = makeCtl(sentB);
    const rec = (await api.get("a")) as { name: string } | null;
    expect(rec?.name).toBe("a");
    expect(sentB).toEqual(["getAll"]);
    expect(sentA).toEqual([]);
  });
});
