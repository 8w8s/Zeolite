import { NativeURL } from "./anchorshim";

export type EmbedPopup = {
  href: string;
  fallback: () => void;
  top?: boolean;
  pid: string;
  name: string;
  dead?: boolean;
};

interface EmbedBridgeState {
  popups: WeakMap<object, (p: EmbedPopup) => void>;
  facadeRouted: WeakSet<object>;
  shut: WeakSet<object>;
  byPid: Map<string, object>;
  pidOf: WeakMap<object, string>;
  pendingByPid: Map<string, EmbedPopup>;
  lastOpen: WeakMap<object, { pid: string; name: string }>;
  ops: WeakMap<object, (op: string, pid: string, name: string, data?: Record<string, unknown>) => void>;
  namedFacades: Map<string, object>;
  pidSeq: number;
}

const BRIDGE_SYM = Symbol.for("__zlEmbedBridge");

export function embedBridge(): EmbedBridgeState {
  const g = globalThis as unknown as Record<symbol, EmbedBridgeState | undefined>;
  let st = g[BRIDGE_SYM];
  if (!st) {
    st = {
      popups: new WeakMap(),
      facadeRouted: new WeakSet(),
      shut: new WeakSet(),
      byPid: new Map(),
      pidOf: new WeakMap(),
      pendingByPid: new Map(),
      lastOpen: new WeakMap(),
      ops: new WeakMap(),
      namedFacades: new Map(),
      pidSeq: 0,
    };
    g[BRIDGE_SYM] = st;
  }
  return st;
}

function targetOriginOf(t: unknown): string {
  if (typeof t !== "string") return "*";
  if (t === "*") return "*";
  if (t === "/") {
    const vo = (globalThis as { __zlVO?: unknown }).__zlVO;
    return typeof vo === "string" && vo && vo !== "null" ? vo : "*";
  }
  let origin: string | null;
  try {
    origin = new NativeURL(t).origin;
  } catch {
    origin = null;
  }
  if (origin === null) {
    const DE = (globalThis as Record<string, unknown>).DOMException;
    if (typeof DE === "function")
      throw new (DE as new (m: string, n: string) => Error)("Invalid targetOrigin '" + t + "'", "SyntaxError");
    throw new Error("Invalid targetOrigin '" + t + "'");
  }
  return origin;
}

export function popupFacade(w: object): object | null {
  const b = embedBridge();
  if (!b.facadeRouted.has(w)) return null;
  const st = b.lastOpen.get(w);
  if (!st) return null;
  const n = st.name;
  let f = n ? b.namedFacades.get(n) : undefined;
  if (!f) {
    const pid = st.pid;
    const send = (op: string, data?: Record<string, unknown>): void => {
      b.ops.get(w)?.(op, b.pidOf.get(f as object) ?? pid, n, data);
    };
    f = {
      name: n,
      get closed(): boolean {
        return b.shut.has(f as object);
      },
      focus() {
        send("popupFocus");
      },
      close() {
        b.shut.add(f as object);
        const cur = b.pidOf.get(f as object) ?? pid;
        const p = b.pendingByPid.get(cur);
        if (p) p.dead = true;
        else send("popupClose");
        b.byPid.delete(cur);
        b.pendingByPid.delete(cur);
        if (n && b.namedFacades.get(n) === f) b.namedFacades.delete(n);
      },
      postMessage(msg: unknown, targetOrigin?: unknown) {
        send("popupMessage", { msg, targetOrigin: targetOriginOf(targetOrigin) });
      },
    };
    b.pidOf.set(f, pid);
    b.byPid.set(pid, f);
    if (n) b.namedFacades.set(n, f);
  } else {
    b.shut.delete(f);
    const old = b.pidOf.get(f);
    if (old !== undefined) {
      const q = b.pendingByPid.get(old);
      if (q) q.dead = true;
      b.byPid.delete(old);
      b.pendingByPid.delete(old);
    }
    b.pidOf.set(f, st.pid);
    b.byPid.set(st.pid, f);
  }
  return f;
}

export function embedPopup(w: object, href: string, fallback: () => void, top?: boolean, name?: string): boolean {
  const b = embedBridge();
  const open = b.popups.get(w);
  if (!open) return false;
  const n = typeof name === "string" ? name : "";
  const pid = "zlp" + ++b.pidSeq;
  open({ href, fallback, top, pid, name: n });
  b.lastOpen.set(w, { pid, name: n });
  return true;
}
