import { describe, it, expect } from "vitest";
import { swShimApply, type SwShimStore } from "../swshim.js";
import { guestHarness } from "../kernel/guests/executor.js";
import { PAGE_MESSAGES } from "../cpgate.js";

function memStore(): SwShimStore {
  let raw: string | null = null;
  return {
    get: () => raw,
    set: (v: string) => {
      raw = v;
    },
    clear: () => {
      raw = null;
    },
  };
}

describe("guest SW security isolation and advanced APIs", () => {
  it("exposes active virtual controller, unwraps zl:guestClientMessage, and hides internal zl:* messages", async () => {
    const store = memStore();
    const posted: unknown[] = [];
    const listeners = new Map<string, Set<EventListener>>();

    const realCtl = { postMessage: (m: unknown) => posted.push(m) };
    const container: Record<string, unknown> = {
      controller: realCtl,
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev: Event) {
        for (const fn of listeners.get(ev.type) ?? []) fn(ev);
        return true;
      },
    };

    swShimApply(container, store, () => "https://app.example/dashboard", {
      engineOrigin: "https://proxy.example",
      forwardRegister: async () => ({ ok: true }),
    });

    // Before registration, controller is null on virtualized origin (never leaks real engine SW)
    expect(container.controller).toBeNull();

    let ctlChanged = false;
    (container.addEventListener as (t: string, fn: () => void) => void)("controllerchange", () => {
      ctlChanged = true;
    });

    const register = container.register as (u: string) => Promise<{
      active: { postMessage: (d: unknown) => void; state: string } | null;
      update: () => Promise<unknown>;
    }>;
    const reg = await register("/sw.js");
    await new Promise((r) => setTimeout(r, 25));

    // After activation, controller returns the site's active VirtualWorker
    expect(container.controller).not.toBeNull();
    expect(container.controller).not.toBe(realCtl);
    expect(ctlChanged).toBe(true);

    // VirtualWorker.postMessage forwards zl:guestMessage
    reg.active!.postMessage({ hello: "sw" });
    expect(posted.some((m) => (m as Record<string, unknown>).type === "zl:guestMessage")).toBe(true);

    // VirtualRegistration.update() forwards zl:guestUpdate
    await reg.update();
    expect(posted.some((m) => (m as Record<string, unknown>).type === "zl:guestUpdate")).toBe(true);

    // Incoming zl:guestClientMessage is unwrapped cleanly; internal zl:* & wrong-origin are dropped
    const received: MessageEvent[] = [];
    (container.addEventListener as (t: string, fn: (e: MessageEvent) => void) => void)("message", (e) => {
      received.push(e);
    });
    const emit = (data: unknown) => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ type: "message", data } as unknown as Event);
      }
    };
    emit({ type: "zl:internalSecret", token: "nope" });
    emit({ type: "zl:guestClientMessage", origin: "https://evil.example", scope: "https://evil.example/", data: "x" });
    emit({ type: "zl:guestClientMessage", origin: "https://app.example", scope: "https://app.example/", data: { ok: 1 } });

    expect(received).toHaveLength(1);
    expect(received[0].data).toEqual({ ok: 1 });
    expect(received[0].origin).toBe("https://app.example");
  });

  it("gates zl:guestMessage and zl:guestUpdate as page-callable control messages", () => {
    expect(PAGE_MESSAGES.has("zl:guestMessage")).toBe(true);
    expect(PAGE_MESSAGES.has("zl:guestUpdate")).toBe(true);
  });

  it("guestHarness virtualizes self.origin/location, scopes BroadcastChannel, and wires advanced SW APIs", () => {
    const src = guestHarness("https://app.example/", "https://app.example/sw.js");
    expect(src).toContain('def("origin"');
    expect(src).toContain('def("location"');
    expect(src).toContain('"zl:bc:"+ZL_O+":"');
    expect(src).toContain("add:function(req)");
    expect(src).toContain("addAll:function(reqs)");
    expect(src).toContain("blob:function()");
    expect(src).toContain('def("skipWaiting",function(){return Promise.resolve();})');
    expect(src).toContain('self["on"+d.type]');
  });
});
