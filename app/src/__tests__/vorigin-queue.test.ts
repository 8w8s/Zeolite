import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPostMessage, beginVirtualOriginVerification, completeVirtualOriginVerification, mintChildProxy } from "../bootstrap/postmsg";
import { applyVirtualOrigin } from "../bootstrap/vorigin";

const ENGINE = "https://engine.example";
const SITE = "https://site.example";
type Listener = (ev: any) => void;

function virtualRealm() {
  const sent: unknown[][] = [];
  const listeners = new Map<string, Listener[]>();
  const w: Record<string, any> = {
    location: { origin: ENGINE, href: ENGINE + "/", pathname: "/" },
    document: {},
    __ZL: { locationOrigin: "virtual" },
    postMessage: (...args: unknown[]) => { sent.push(args); },
    addEventListener: (type: string, listener: Listener) => {
      const all = listeners.get(type) ?? [];
      all.push(listener);
      listeners.set(type, all);
    },
    removeEventListener: (type: string, listener: Listener) => {
      const all = listeners.get(type) ?? [];
      const at = all.indexOf(listener);
      if (at >= 0) all.splice(at, 1);
    },
  };
  w.parent = w;
  w.window = w;
  w.self = w;
  return { w, sent, listeners };
}

function controller() {
  const calls: Array<[unknown, MessagePort[]]> = [];
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: {
        postMessage: (message: unknown, transfer: MessagePort[]) => {
          calls.push([message, transfer]);
        },
      },
      addEventListener: () => {},
    },
  });
  return calls;
}

function setup() {
  const realm = virtualRealm();
  const calls = controller();
  applyPostMessage(realm.w);
  applyVirtualOrigin(realm.w);
  const proxy = mintChildProxy(ENGINE, realm.w)!;
  return { ...realm, calls, proxy };
}

function manualSetup() {
  const realm = virtualRealm();
  const nonce = beginVirtualOriginVerification(realm.w);
  if (!nonce) throw new Error("watcher installation failed");
  applyPostMessage(realm.w);
  const proxy = mintChildProxy(ENGINE, realm.w)!;
  return { ...realm, nonce, proxy };
}

function finish(realm: ReturnType<typeof manualSetup>, vo: string | null): void {
  completeVirtualOriginVerification(realm.w, realm.nonce, vo);
}

async function answer(calls: Array<[unknown, MessagePort[]]>, vo: string | null, index = 0) {
  calls[index][1][0].postMessage({ vo });
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("verified virtual-origin postMessage waiting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("holds wildcard and foreign sends, then releases them FIFO with transfers intact", async () => {
    const { w, sent, calls, proxy } = setup();
    const firstPort = { kind: "first" };
    const secondPort = { kind: "second" };
    proxy.postMessage("first", "*");
    proxy.postMessage("second", SITE, [firstPort]);
    proxy.postMessage("third", { targetOrigin: SITE, transfer: [secondPort] });
    expect(sent).toHaveLength(0);

    await answer(calls, SITE);
    expect(sent.map((args) => args[0])).toEqual(["first", "second", "third"]);
    expect(sent[0][1]).toBe("*");
    expect(sent[1]).toEqual(["second", ENGINE, [firstPort]]);
    expect(sent[2]).toEqual(["third", { targetOrigin: ENGINE, transfer: [secondPort] }]);
    expect(w.__zlVO).toBe(SITE);
  });

  it("drops a queued wrong-origin send after verification", async () => {
    const { sent, calls, proxy } = setup();
    proxy.postMessage("wrong", "https://wrong.example");
    expect(sent).toHaveLength(0);
    await answer(calls, SITE);
    expect(sent).toHaveLength(0);
  });

  it("does not treat a forged public marker as verified", async () => {
    const { w, sent, calls, proxy } = setup();
    Object.defineProperty(w, "__zlVO", { value: "https://forged.example", configurable: true });
    proxy.postMessage("forged", "https://forged.example");
    expect(sent).toHaveLength(0);
    await answer(calls, SITE);
    expect(sent).toHaveLength(0);
  });

  it("fails closed when a virtual frame has no service-worker controller", () => {
    const realm = virtualRealm();
    vi.stubGlobal("navigator", {
      serviceWorker: { controller: null, addEventListener: () => {} },
    });
    applyPostMessage(realm.w);
    applyVirtualOrigin(realm.w);
    const proxy = mintChildProxy(ENGINE, realm.w)!;
    proxy.postMessage("wildcard", "*");
    proxy.postMessage("foreign", SITE);
    expect(realm.sent).toHaveLength(0);
    expect("__zlVO" in realm.w).toBe(false);
  });

  it("drops queued sends when verification fails", async () => {
    const { w, sent, calls, proxy } = setup();
    proxy.postMessage("wait", "*");
    expect(sent).toHaveLength(0);
    await answer(calls, null);
    expect(sent).toHaveLength(0);
    expect("__zlVO" in w).toBe(false);
  });

  it("does not release a queue or set a marker from a stale document reply", async () => {
    const { w, sent, calls, proxy } = setup();
    proxy.postMessage("stale", "*");
    w.document = { replacement: true };
    w.location.href = ENGINE + "/replacement";
    await answer(calls, SITE);
    expect(sent).toHaveLength(0);
    expect("__zlVO" in w).toBe(false);
  });

  it("does not relabel an unmarked child with the receiver origin", async () => {
    const { w, listeners, calls } = setup();
    await answer(calls, SITE);
    const seen: any[] = [];
    w.addEventListener("message", (ev: any) => seen.push(ev));
    const child = {};
    for (const listener of listeners.get("message") ?? []) {
      listener({ origin: ENGINE, source: child, data: "child" });
      listener({ origin: ENGINE, source: w, data: "self" });
    }
    expect(seen[0].origin).toBe(ENGINE);
    expect(seen[1].origin).toBe(SITE);
  });
});


describe("verified virtual-origin queue boundaries", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps real-origin sends immediate while foreign and wildcard sends wait", () => {
    const realm = manualSetup();
    realm.proxy.postMessage("real", ENGINE);
    expect(realm.sent.map((args) => args[0])).toEqual(["real"]);
    realm.proxy.postMessage("foreign", SITE);
    realm.proxy.postMessage("star", "*");
    expect(realm.sent.map((args) => args[0])).toEqual(["real"]);
    finish(realm, SITE);
    expect(realm.sent.map((args) => args[0])).toEqual(["real", "foreign", "star"]);
  });

  it("caps each target queue at 32 messages", () => {
    const realm = manualSetup();
    for (let i = 0; i < 40; i++) realm.proxy.postMessage(i, "*");
    expect(realm.sent).toHaveLength(0);
    finish(realm, SITE);
    expect(realm.sent.map((args) => args[0])).toEqual(
      Array.from({ length: 32 }, (_, i) => i),
    );
  });

  it("caps the pending target map at 64 and evicts the oldest", () => {
    const realms = Array.from({ length: 65 }, () => manualSetup());
    realms.forEach((realm, i) => realm.proxy.postMessage(i, "*"));
    try {
      finish(realms[0], SITE);
      expect(realms[0].sent).toHaveLength(0);
      finish(realms[1], SITE);
      expect(realms[1].sent.map((args) => args[0])).toEqual([1]);
    } finally {
      for (let i = 1; i < realms.length; i++) finish(realms[i], SITE);
    }
  });

  it("drops a pending queue after 6000 ms", () => {
    vi.useFakeTimers();
    const realm = manualSetup();
    realm.proxy.postMessage("wait", "*");
    vi.advanceTimersByTime(5999);
    expect(realm.sent).toHaveLength(0);
    vi.advanceTimersByTime(1);
    finish(realm, SITE);
    expect(realm.sent).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("installs a frozen non-configurable verification watcher", () => {
    const realm = manualSetup();
    const d = Object.getOwnPropertyDescriptor(realm.w, Symbol.for("__zlVOVerified"));
    expect(d).toMatchObject({ configurable: false, enumerable: false, writable: false });
    expect(Object.isFrozen(d?.value)).toBe(true);
  });

  it("preserves FIFO during reentrant delivery and isolates a failed entry", () => {
    const realm = virtualRealm();
    let proxy: Record<string, any>;
    let reentered = false;
    realm.w.postMessage = (...args: unknown[]) => {
      realm.sent.push(args);
      if (args[0] === "first" && !reentered) {
        reentered = true;
        proxy.postMessage("reentrant", "*");
        throw new Error("expected test failure");
      }
    };
    const nonce = beginVirtualOriginVerification(realm.w);
    if (!nonce) throw new Error("watcher installation failed");
    applyPostMessage(realm.w);
    proxy = mintChildProxy(ENGINE, realm.w)!;
    proxy.postMessage("first", "*");
    proxy.postMessage("second", "*");
    completeVirtualOriginVerification(realm.w, nonce, SITE);
    expect(realm.sent.map((args) => args[0])).toEqual(["first", "second", "reentrant"]);
  });
});


function slashFixture(senderVo: string | null, targetVo: string | null) {
  const sender = virtualRealm();
  const target = virtualRealm();
  sender.w.location.href = ENGINE + "/j/sender";
  target.w.location.href = ENGINE + "/j/target";
  target.w.parent = sender.w;
  target.w.top = sender.w;
  const senderNonce = beginVirtualOriginVerification(sender.w);
  const targetNonce = beginVirtualOriginVerification(target.w);
  if (!senderNonce || !targetNonce) throw new Error("watcher installation failed");
  const proto: Record<string, any> = {};
  Object.defineProperty(proto, "contentWindow", { get: () => target.w, configurable: true });
  sender.w.HTMLIFrameElement = { prototype: proto };
  applyPostMessage(sender.w);
  applyPostMessage(target.w);
  const finishSender = (vo: string | null) => completeVirtualOriginVerification(sender.w, senderNonce, vo);
  const finishTarget = (vo: string | null) => completeVirtualOriginVerification(target.w, targetNonce, vo);
  if (senderVo !== null) finishSender(senderVo);
  if (targetVo !== null) finishTarget(targetVo);
  const proxy = proto.contentWindow as Record<string, any>;
  return { sender, target, proxy, finishSender, finishTarget };
}

describe("verified virtual-origin slash targeting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("drops standard, options, and legacy slash sends across verified virtual origins", () => {
    const { target, proxy } = slashFixture(SITE, "https://other.example");
    proxy.postMessage("standard", "/");
    proxy.postMessage("options", { targetOrigin: "/" });
    proxy.postMessage("legacy", [], "/");
    expect(target.sent).toHaveLength(0);
  });

  it("delivers slash sends when both verified virtual origins match", () => {
    const { target, proxy } = slashFixture(SITE, SITE);
    proxy.postMessage("standard", "/");
    proxy.postMessage("options", { targetOrigin: "/" });
    expect(target.sent.map((args) => args[0])).toEqual(["standard", "options"]);
  });

  it("waits for both verified origins and preserves FIFO order", () => {
    const { target, proxy, finishSender, finishTarget } = slashFixture(null, null);
    proxy.postMessage("first", "/");
    proxy.postMessage("second", "/");
    finishTarget(SITE);
    expect(target.sent).toHaveLength(0);
    finishSender(SITE);
    expect(target.sent.map((args) => args[0])).toEqual(["first", "second"]);
  });
});
