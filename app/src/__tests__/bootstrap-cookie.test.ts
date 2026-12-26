import { afterEach, describe, expect, it } from "vitest";
import { applyCookie, deletionShaped } from "../bootstrap/cookie";

type PortLike = { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(d: unknown): void };

function installRealm(): { jarPort: PortLike | null; doc: Record<string, unknown> } {
  const captured: { port: PortLike | null } = { port: null };
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: {
      serviceWorker: {
        controller: {
          postMessage: (_msg: unknown, transfer?: unknown[]) => {
            if (transfer && transfer.length) captured.port = transfer[0] as PortLike;
          },
        },
      },
    },
    configurable: true,
    writable: true,
  });
  const doc: Record<string, unknown> = {};
  applyCookie("site-token", doc as unknown as Document);
  if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
  return { jarPort: captured.port, doc };
}

const settle = () => new Promise<void>((res) => setTimeout(res, 0));

async function ticks(until?: () => boolean, max = 200): Promise<void> {
  for (let i = 0; i < max && !(until && until()); i++) await settle();
}

describe("deletionShaped", () => {
  it("detects max-age 0 and negative", () => {
    expect(deletionShaped("b=; Max-Age=0")).toBe(true);
    expect(deletionShaped("b=; max-age=-1")).toBe(true);
  });
  it("detects a past Expires and keeps a future one", () => {
    expect(deletionShaped("b=; Expires=Thu, 01 Jan 1970 00:00:00 GMT")).toBe(true);
    expect(deletionShaped("b=1; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT")).toBe(false);
    expect(deletionShaped("b=; Expires=Fri, 01 Jan 2100 00:00:00 GMT")).toBe(false);
  });
  it("treats a plain write and an unparsable date as not a deletion", () => {
    expect(deletionShaped("a=3")).toBe(false);
    expect(deletionShaped("b=; Expires=not-a-date")).toBe(false);
  });
});

describe("document.cookie optimistic copy", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__zl;
  });

  it("serves the jar view after the reply lands", async () => {
    const { jarPort, doc } = installRealm();
    jarPort!.postMessage({ cookie: "a=1; b=2" });
    await ticks(() => (doc as unknown as Document).cookie === "a=1; b=2");
    expect((doc as unknown as Document).cookie).toBe("a=1; b=2");
  });

  it("a deletion-shaped write removes the name immediately (contract)", async () => {
    const { jarPort, doc } = installRealm();
    jarPort!.postMessage({ cookie: "a=1; b=2" });
    await ticks(() => (doc as unknown as Document).cookie === "a=1; b=2");
    (doc as unknown as Document).cookie = "b=; Max-Age=0";

    expect((doc as unknown as Document).cookie).toBe("a=1");
  });

  it("a plain write stays optimistic and a later jar reply corrects", async () => {
    const { jarPort, doc } = installRealm();
    jarPort!.postMessage({ cookie: "a=1" });
    await ticks(() => (doc as unknown as Document).cookie === "a=1");
    (doc as unknown as Document).cookie = "a=2";
    expect((doc as unknown as Document).cookie).toBe("a=2");
    jarPort!.postMessage({ cookie: "a=9" });
    await ticks(() => (doc as unknown as Document).cookie === "a=9");
    expect((doc as unknown as Document).cookie).toBe("a=9");
  });

  it("rejects single-label TLD and mismatched Domain= writes from the optimistic copy", async () => {
    const { jarPort, doc } = installRealm();
    doc.defaultView = { __zl: { hostname: "scalebrowser.net" } };
    jarPort!.postMessage({ cookie: "a=1" });
    await ticks(() => (doc as unknown as Document).cookie === "a=1");

    (doc as unknown as Document).cookie = "_pxttld=1; Domain=.net; Path=/";
    expect((doc as unknown as Document).cookie).toBe("a=1");

    (doc as unknown as Document).cookie = "_pxttld=1; Domain=evil.com; Path=/";
    expect((doc as unknown as Document).cookie).toBe("a=1");

    (doc as unknown as Document).cookie = "_pxttld=1; Domain=.scalebrowser.net; Path=/";
    expect((doc as unknown as Document).cookie).toBe("a=1; _pxttld=1");
  });

  it("wraps Document.prototype.cookie so descriptor access stays in the virtual jar", async () => {
    const captured: { port: PortLike | null } = { port: null };
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: {
        serviceWorker: {
          controller: {
            postMessage: (_msg: unknown, transfer?: unknown[]) => {
              if (transfer && transfer.length) captured.port = transfer[0] as PortLike;
            },
          },
        },
      },
      configurable: true,
      writable: true,
    });
    let nativeCookie = "real=leak";
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "cookie", {
      configurable: true,
      enumerable: true,
      get: () => nativeCookie,
      set: (v: unknown) => {
        nativeCookie = String(v);
      },
    });
    const doc: Record<string, unknown> = Object.create(proto);
    doc.defaultView = { Document: { prototype: proto } };
    applyCookie("site-token", doc as unknown as Document);
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);

    const pd = Object.getOwnPropertyDescriptor(proto, "cookie")!;
    expect(pd.get!.call(doc)).toBe("");
    pd.set!.call(doc, "a=1; Path=/");
    expect(pd.get!.call(doc)).toBe("a=1");
    expect(nativeCookie).toBe("real=leak");
    const other = Object.create(proto);
    expect(pd.get!.call(other)).toBe("real=leak");
  });
});
