import { describe, it, expect } from "vitest";
import { swShimApply, type SwShimStore } from "../swshim.js";
import { GuestKernel, guestHarness, type GuestPortLike } from "../kernel/guests/executor.js";
import { PAGE_MESSAGES } from "../cpgate.js";
import { fnv1a } from "../bootstrap/siteid.js";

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

function fakePort(): GuestPortLike & { sent: unknown[]; deliver: (d: unknown) => void } {
  const p: GuestPortLike & { sent: unknown[]; deliver: (d: unknown) => void } = {
    sent: [],
    onmessage: null,
    postMessage(d: unknown) {
      p.sent.push(d);
    },
    close() {},
    deliver(d: unknown) {
      p.onmessage?.({ data: d });
    },
  };
  return p;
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

    expect(container.controller).not.toBeNull();
    expect(container.controller).not.toBe(realCtl);
    expect(ctlChanged).toBe(true);

    reg.active!.postMessage({ hello: "sw" });
    expect(posted.some((m) => (m as Record<string, unknown>).type === "zl:guestMessage")).toBe(true);

    await reg.update();
    expect(posted.some((m) => (m as Record<string, unknown>).type === "zl:guestUpdate")).toBe(true);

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

  it("enforces CORS on cross-origin guestNetFetch and filters clients.matchAll to same origin", async () => {
    const k = new GuestKernel(() => 1000);
    const host = fakePort();
    const guest = fakePort();
    k.registerHost(host);
    k.wireClients(() => [
      { id: "c1", url: "https://app.example/home", kind: "window" },
      { id: "c2", url: "https://bank.example/secret", kind: "window" },
    ]);
    k.wireFetch(async (req): Promise<{ status: number; headers: Record<string, string>; body: string }> => {
      if (req.url.startsWith("https://bank.example/")) {
        return { status: 200, headers: { "content-type": "application/json" }, body: '{"bal":999}' };
      }
      return {
        status: 200,
        headers: { "access-control-allow-origin": "https://app.example" },
        body: "ok",
      };
    });

    k.spawn(
      { pageUrl: "https://app.example/", scriptURL: "https://app.example/sw.js", script: "self.onfetch=()=>{};" },
      () => {},
    );
    const spawnMsg = host.sent[0] as { id: number; origin: string; scope: string };
    host.deliver({ kind: "zl:guestSpawned", id: spawnMsg.id, origin: spawnMsg.origin, scope: spawnMsg.scope, port: guest });

    // clients.matchAll must only return same-origin client c1
    guest.sent.length = 0;
    guest.deliver({ zl: "guestControl", op: "matchAll", id: 1 });
    const clRes = guest.sent.find((m) => (m as { zl?: string }).zl === "guestClientsResult") as { clients: Array<{ id: string }> };
    expect(clRes.clients.map((c) => c.id)).toEqual(["c1"]);

    // Cross-origin fetch without ACAO is blocked
    guest.sent.length = 0;
    guest.deliver({ zl: "guestNetFetch", id: 2, url: "https://bank.example/me", method: "GET", headers: {}, body: null });
    await new Promise((r) => setTimeout(r, 15));
    const blocked = guest.sent.find((m) => (m as { id?: number }).id === 2) as { ok: boolean; error?: string };
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("CORS");

    // Cross-origin fetch with matching ACAO succeeds
    guest.deliver({ zl: "guestNetFetch", id: 3, url: "https://cdn.example/data.txt", method: "GET", headers: {}, body: null });
    await new Promise((r) => setTimeout(r, 15));
    const allowed = guest.sent.find((m) => (m as { id?: number }).id === 3) as { ok: boolean; body?: string };
    expect(allowed.ok).toBe(true);
    expect(allowed.body).toBe("ok");

    // Cross-origin non-simple method (DELETE) is rejected before hitting upstream
    guest.deliver({ zl: "guestNetFetch", id: 4, url: "https://cdn.example/item", method: "DELETE", headers: {}, body: null });
    const delBlocked = guest.sent.find((m) => (m as { id?: number }).id === 4) as { ok: boolean; error?: string };
    expect(delBlocked.ok).toBe(false);
  });

  it("gates zl:guestMessage and zl:guestUpdate as page-callable control messages", () => {
    expect(PAGE_MESSAGES.has("zl:guestMessage")).toBe(true);
    expect(PAGE_MESSAGES.has("zl:guestUpdate")).toBe(true);
  });

  it("guestHarness virtualizes self.origin/location, aligns BroadcastChannel prefix with page isolation, and wires advanced SW APIs", () => {
    const src = guestHarness("https://app.example/", "https://app.example/sw.js");
    expect(src).toContain('def("origin"');
    expect(src).toContain('def("location"');
    expect(src).toContain('"bc":"zl:' + fnv1a("https://app.example") + ':"');
    expect(src).toContain("new OBC(ZL.bc+raw)");
    expect(src).toContain("add:function(req)");
    expect(src).toContain("addAll:function(reqs)");
    expect(src).toContain("blob:function()");
    expect(src).toContain('def("skipWaiting",function(){return Promise.resolve();})');
    expect(src).toContain('self["on"+d.type]');
  });
});
